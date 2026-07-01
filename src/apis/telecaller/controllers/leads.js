// POST /api/telecaller/leads — Lead intake (Track1 §4.2, §8 Day 1).
//
// Flow:
//   1. Look up / create the SAP BusinessPartner on Ashva by phone.
//   2. Create a SalesOpportunity for that BP.
//   3. Insert a row into lead_extensions (telecaller_crm) keyed by
//      opportunity_doc_entry. This row is the long-lived state the dashboard
//      reads from — the SAP doc is the system of record for stage, this
//      table is the telecaller's working surface.
//
// Frontend sends the leadIntakeSchema shape from lib/schemas/lead-intake.ts.
// Field names below intentionally match it.

import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { getActiveSalesEmployees, getIndiaStates } from './sapRefs.js';
import { syncUdfsToSap } from '../../../utils/sapUdfSync.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';
import { enumValidationError } from '../../../utils/dbErrors.js';
import { withTransaction } from '../../../utils/withTransaction.js';
import { seedFirstContact, materializeAndAdvance } from './firstContact.js';
import { toIST } from '../../../utils/istClock.js';

const BASE_URL = process.env.BASE_URL;
const TEST_MODE = process.env.TEST_MODE === 'true';
const TEST_TAG = process.env.TEST_TAG || '[TELECALLER-TEST]';
// First-contact automation gated OFF by default. When on, confirming a lead's
// phone starts its automated FIRST CONTACT campaign (the worker schedules the
// touches). Off → no behaviour change.
const FIRST_CONTACT_AUTOMATION = process.env.FIRST_CONTACT_AUTOMATION === 'true';

// Ashva-specific BP creation constants. Lifted from chesa_api_gateway's
// AddNewBP.js — the only place in the main repo with the up-to-date Ashva
// rules. Keep these in lockstep with AddNewBP.js when SAP admin changes
// numbering series or fixes OCPR.
const ASHVA_BP_SERIES = 93;     // Series 84 was exhausted on 2026-05-18.
const ASHVA_BP_GROUP_CODE = 100;

// State name → SAP code is resolved live from Ashva's own States master
// (see getIndiaStates in sapRefs.js). A hardcoded map drifted from Ashva's
// non-standard codes (Karnataka is 'KT' there, not 'KA') and caused -5002
// rejects, so it was removed in favor of the SAP-sourced lookup.

// Placeholder PAN for the BPFiscalTaxIDCollection.TaxId0 field.
// Format follows SAP B1's India PAN regex: [A-Z]{5}[0-9]{4}[A-Z]
//   PND   = "Pending" (greppable in SAP reports)
//   P     = "Personal" PAN holder code
//   <I>   = first letter of customer name
//   <NNNN><L> = random suffix for uniqueness (TaxId0 is UNIQUE in Ashva).
// CSR overwrites with the real PAN in SAP UI later.
const generatePlaceholderPAN = (customerName) => {
  const rawInit = String(customerName || '').trim().charAt(0).toUpperCase();
  const init = /^[A-Z]$/.test(rawInit) ? rawInit : 'X';
  const randDigits = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
  const randLetter = String.fromCharCode(65 + Math.floor(Math.random() * 26));
  return `PNDP${init}${randDigits}${randLetter}`;
};

const isSapDuplicateError = (payload) => {
  const code = payload?.error?.code ?? payload?.code;
  return code === -2035 || code === '-2035';
};

// Ashva rejects a BP whose state code isn't in its state master with -5002
// "[OCRD.State1] , 'Linked value XX does not exist'". Detect it so we can retry
// with the OTH catch-all (and fail with a clean 422 rather than a raw 500).
const isSapStateError = (payload) => {
  const code = payload?.error?.code ?? payload?.code;
  const msg = payload?.error?.message?.value || payload?.error?.message || '';
  return (code === -5002 || code === '-5002') && /State/i.test(String(msg));
};

// SAP B1 InterestLevel uses integer codes. Verified against
// chesa_api_gateway/src/apis/Sales/GetOpenLeads.js interestMapping (the
// canonical reverse mapping used everywhere in the existing dashboards).
//   -1 = Cold, 1 = Warm, 2 = Hot, 3 = Very Hot, 4 = Very HOT, 5 = Enquiry
const INTEREST_LEVEL_CODE = {
  cold: -1,
  warm: 1,
  hot: 2,
  very_hot: 3,
  just_exploring: 5, // form's "just_exploring" maps to Enquiry
};

// Budget bucket → rupee amount. SAP's MaxLocalTotal/MaxSystemTotal expect a
// numeric value, but the frontend form (lib/schemas/lead-intake.ts) collects
// a categorical bucket. Use the bucket's upper bound as a reasonable proxy.
const BUDGET_BUCKET_TO_AMOUNT = {
  '<5L':   300000,    // mid-point of "under ₹5L"
  '5-10L': 750000,
  '10-25L': 1750000,
  '25L+':  3000000,
};

const toNumericBudget = (raw) => {
  if (raw == null || raw === '') return 0;
  if (typeof raw === 'number') return raw;
  if (BUDGET_BUCKET_TO_AMOUNT[raw] != null) return BUDGET_BUCKET_TO_AMOUNT[raw];
  // Numeric strings ("250000") fall through to here.
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
};

// SAP B1 stores Sales Opportunity source as a numeric SequenceNo in the
// SalesOpportunitySourcesSetup table; descriptions ("Referral", "Website",
// etc.) live alongside. The frontend dropdown sends descriptions, so we
// resolve at request time and cache for 30 min. Refresh by restarting the
// gateway or letting the cache expire.
let sourceLookupCache = null;        // { fetchedAt, byDescription, byNormalized, all }
const SOURCE_CACHE_TTL_MS = 30 * 60 * 1000;

const normalizeSourceKey = (s) =>
  String(s || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');

const getSourceLookup = async () => {
  if (sourceLookupCache && Date.now() - sourceLookupCache.fetchedAt < SOURCE_CACHE_TTL_MS) {
    return sourceLookupCache;
  }
  const resp = await sapRequest({
    dbType: TELECALLER_SAP_DB,
    method: 'get',
    url: `${BASE_URL}/SalesOpportunitySourcesSetup?$select=SequenceNo,Description`,
  });
  const rows = resp.data?.value || [];
  const byDescription = {};
  const byNormalized = {};
  rows.forEach((r) => {
    if (r.Description != null) {
      byDescription[r.Description] = r.SequenceNo;
      byNormalized[normalizeSourceKey(r.Description)] = r.SequenceNo;
    }
  });
  sourceLookupCache = { fetchedAt: Date.now(), byDescription, byNormalized, all: rows };
  console.log(`[createLead] cached ${rows.length} Source rows from SAP setup table`);
  return sourceLookupCache;
};

const resolveSourceCode = async (raw) => {
  if (raw == null || raw === '') return null;
  // Numeric input (or numeric string) — pass through.
  if (Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);

  const lookup = await getSourceLookup();
  // 1. exact Description match
  if (lookup.byDescription[raw] != null) return lookup.byDescription[raw];
  // 2. normalized match — handles case + spaces ("Cold Call" vs "cold_call")
  const norm = normalizeSourceKey(raw);
  if (lookup.byNormalized[norm] != null) return lookup.byNormalized[norm];
  return null; // caller decides whether to fail loud or skip
};

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Ashva BP creation. Closely follows AddNewBP.js's `selectedDB === 'ashva'`
// branch in chesa_api_gateway. The Ashva-specific quirks (verified 2026-05-18):
//   • Series 84 was exhausted — use 93. -4002 means it's been bumped again.
//   • OCPR (contacts) table rejects all new rows — must skip ContactPerson
//     and ContactEmployees entirely.
//   • Ashva enforces P.A.N. on every new BP (-10000908) → send a placeholder
//     in BPFiscalTaxIDCollection.TaxId0. UNIQUE collisions (-2035) trigger
//     a regenerate + retry, up to 3 attempts.
const findOrCreateBusinessPartner = async ({ phone, phone2, name, email, address, pincode, city, stateCode }) => {
  const filter = encodeURIComponent(`Cellular eq '${phone}'`);
  const lookupUrl = `${BASE_URL}/BusinessPartners?$filter=${filter}&$select=CardCode`;

  const lookup = await sapRequest({
    dbType: TELECALLER_SAP_DB,
    method: 'get',
    url: lookupUrl,
  });
  if (lookup.data?.value?.length) {
    return { cardCode: lookup.data.value[0].CardCode, created: false };
  }

  // stateCode is resolved upstream from SAP's own States master, so it's always
  // a code Ashva accepts (no KA/KT-style drift, no dead 'OTH' fallback).
  const buildBpData = (taxId) => ({
    CardName: TEST_MODE ? `${TEST_TAG} ${name}` : name,
    CardType: 'cCustomer',
    GroupCode: ASHVA_BP_GROUP_CODE,
    Address: address || city || '',
    ZipCode: pincode,
    Currency: 'INR',
    Cellular: phone,
    // WhatsApp number captured at intake is persisted to SAP's Phone2 field;
    // the lead-detail enrichment (sapBpCache.js -> Phone2) surfaces it as phone2.
    ...(phone2 ? { Phone2: phone2 } : {}),
    City: city,
    Country: 'IN',
    EmailAddress: email || null,
    Block: city,
    BillToState: stateCode,
    ShipToState: stateCode,
    ShipToDefault: name,
    BilltoDefault: name,
    SubjectToWithholdingTax: 'boNO',
    CompanyPrivate: 'cCompany',
    Series: ASHVA_BP_SERIES,
    Notes: TEST_MODE ? `${TEST_TAG} telecaller test run` : null,
    BPAddresses: [
      {
        AddressName: name,
        Street: address || city || '',
        Block: city, ZipCode: pincode, City: city,
        Country: 'IN', State: stateCode,
        AddressType: 'bo_BillTo',
      },
      {
        AddressName: name,
        Street: address || city || '',
        Block: city, ZipCode: pincode, City: city,
        Country: 'IN', State: stateCode,
        AddressType: 'bo_ShipTo',
      },
    ],
    // Ashva-only: PAN is mandatory; OCPR is broken so no ContactEmployees.
    BPFiscalTaxIDCollection: [{ TaxId0: taxId }],
  });

  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const bpData = buildBpData(generatePlaceholderPAN(name));
    try {
      const created = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'post',
        url: `${BASE_URL}/BusinessPartners`,
        data: bpData,
      });
      if (!created.data?.CardCode) {
        throw new Error('SAP returned no CardCode on BP create');
      }
      return { cardCode: created.data.CardCode, created: true };
    } catch (err) {
      lastError = err;
      const sapPayload = err.response?.data;
      if (isSapDuplicateError(sapPayload) && attempt < 4) {
        console.warn(`[createLead] Ashva -2035 PAN collision on attempt ${attempt}, retrying with new PAN`);
        continue;
      }
      throw err; // not a retryable collision
    }
  }
  // If creation kept failing with -2035 "already exists", a BP for this phone
  // likely already exists (duplicate phone) — re-lookup by Cellular and reuse
  // it rather than surfacing a raw SAP 500.
  if (isSapDuplicateError(lastError?.response?.data)) {
    try {
      const relookup = await sapRequest({ dbType: TELECALLER_SAP_DB, method: 'get', url: lookupUrl });
      if (relookup.data?.value?.length) {
        return { cardCode: relookup.data.value[0].CardCode, created: false };
      }
    } catch { /* fall through to throw */ }
  }
  throw lastError || new Error('BP creation exhausted retries');
};

const buildInterestsArray = (product1Id, product2Id) => {
  const ids = [product1Id, product2Id].filter(Boolean);
  return ids.map((id, idx) => ({
    RowNo: idx + 1,
    InterestId: id,
    ...(idx === 0 ? { PrimaryInterest: 'tYES' } : {}),
  }));
};

export const createLead = async (req, res) => {
  const {
    leadName, phoneNumber, whatsappNumber, email,
    state, city, pincode, address,
    equipmentInterest, source, category, product1Id, product2Id,
    interestLevel, budget, ourEmployee, expectedBy,
    purchaseType,
  } = req.body || {};

  if (!leadName || !phoneNumber) {
    return res.status(400).json({ success: false, message: 'leadName and phoneNumber are required' });
  }

  // ── Validate inputs BEFORE creating any SAP BusinessPartner, so a bad
  // request can't leave an orphan BP behind in Ashva. (These checks used to
  // run AFTER findOrCreateBusinessPartner.)
  // SAP InterestLevel is a numeric ENUM; the form sends a label like "warm".
  const interestCode = INTEREST_LEVEL_CODE[interestLevel] ?? Number(interestLevel);
  if (!Number.isInteger(interestCode)) {
    return res.status(400).json({
      success: false,
      message: `Invalid interestLevel "${interestLevel}". Expected one of: ${Object.keys(INTEREST_LEVEL_CODE).join(', ')}`,
    });
  }
  // The sales employee is now assigned later at the handover stage, so an owner
  // is OPTIONAL at intake. If the caller still sends a numeric EmployeeID we
  // honor it; otherwise the opportunity is created unowned (SalesPerson -1) and
  // gets its real salesperson on handover (see handover.js).
  const ownerId = Number.isInteger(Number(ourEmployee)) ? Number(ourEmployee) : null;
  // SAP rejects a SalesOpportunity whose Potential Amount is <= 0, so budget is
  // effectively mandatory — fail fast with a clear 422 instead of a SAP -5002 500.
  const budgetAmount = toNumericBudget(budget);
  if (!budgetAmount || budgetAmount <= 0) {
    return res.status(422).json({
      success: false,
      message: 'budget is required and must be greater than 0 (e.g. "<5L", "5-10L", "10-25L", "25L+")',
    });
  }

  try {
    // If an owner was supplied, confirm it's active in Ashva (read-only SAP
    // lookup, no BP created yet). DataOwnershipfield = EmployeeID, SalesPerson =
    // SalesPersonCode. When no owner is supplied the opportunity is created
    // unowned — SAP's "no salesperson" sentinel (-1) — and is assigned at
    // handover. SAP rejects an empty SalesPerson, so -1 is the explicit default.
    let ownerCode;
    let ownerSalesPersonCode = -1;
    if (ownerId != null) {
      const { byId } = await getActiveSalesEmployees();
      const ownerRow = byId[ownerId];
      if (!ownerRow) {
        return res.status(422).json({
          success: false,
          message: `Employee ${ownerId} is not an active sales employee in Ashva. Pick from /api/telecaller/sap/employees.`,
        });
      }
      ownerCode = ownerRow.employeeId;
      ownerSalesPersonCode = ownerRow.salesPersonCode;
    }

    // Resolve the state to Ashva's own code from its States master. The intake
    // dropdown is populated from this same list, so a valid pick always resolves;
    // a stale/unknown value is rejected up front (before any BP is created)
    // instead of failing deep in the SAP create with a -5002.
    const { byName: stateByName } = await getIndiaStates();
    const stateCode = state ? stateByName[state] : null;
    if (state && !stateCode) {
      return res.status(422).json({
        success: false,
        error: 'invalid_state',
        message: `State "${state}" is not configured in SAP for Ashva. Please choose a state from the list.`,
      });
    }

    const sourceCode = await resolveSourceCode(source);
    if (source && sourceCode == null) {
      // Don't block the create — log it loudly and store the raw value in
      // Remarks so the CSR sees what the telecaller picked.
      console.warn(
        `[createLead] No SAP Source matched "${source}". Continuing without Source. ` +
        `Configured sources: ${(sourceLookupCache?.all || []).map((r) => r.Description).join(' | ')}`,
      );
    }

    // All inputs valid — now create/find the SAP BusinessPartner.
    const { cardCode } = await findOrCreateBusinessPartner({
      phone: phoneNumber, phone2: whatsappNumber, name: leadName, email, address, pincode, city, stateCode,
    });

    const startDate = new Date().toISOString();
    const closing = expectedBy ? new Date(expectedBy).toISOString() : (() => {
      const t = new Date(); t.setDate(t.getDate() + 1); t.setUTCHours(0, 0, 0, 0); return t.toISOString();
    })();

    const oppPayload = {
      CardCode: cardCode,
      InterestLevel: interestCode,
      StartDate: startDate,
      PredictedClosingDate: closing,
      MaxLocalTotal: budgetAmount,
      MaxSystemTotal: budgetAmount,
      LinkedDocumentType: -1,
      ...(ownerCode != null ? { DataOwnershipfield: ownerCode } : {}),
      SalesPerson: ownerSalesPersonCode,
      // Source is a numeric SequenceNo in SAP — omit the key entirely when
      // unresolved so SAP doesn't get a string and fail the create.
      ...(sourceCode != null ? { Source: sourceCode } : {}),
      Remarks: `${TEST_MODE ? TEST_TAG + ' ' : ''}[telecaller] equipment=${equipmentInterest || ''} category=${category || ''}${sourceCode == null && source ? ` source-fallback=${source}` : ''}`,
      SalesOpportunitiesLines: [
        {
          StartDate: startDate,
          ClosingDate: closing,
          StageKey: 1,
          MaxLocalTotal: budgetAmount,
          ...(ownerCode != null ? { DataOwnershipfield: ownerCode } : {}),
          SalesPerson: ownerSalesPersonCode,
        },
      ],
      SalesOpportunitiesInterests: buildInterestsArray(product1Id, product2Id),
    };

    const oppResp = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'post',
      url: `${BASE_URL}/SalesOpportunities`,
      data: oppPayload,
    });

    const oppDocEntry = oppResp.data?.SequentialNo || oppResp.data?.DocEntry;
    if (!oppDocEntry) {
      throw new Error('SAP did not return a DocEntry for the new opportunity');
    }

    // Persist the captured contact / location / interest locally too — not just
    // in SAP. This is what the dashboard reads first, so the lead-detail view
    // shows real data instantly even when the live SAP BP fetch is slow/down.
    const insertSql = `
      INSERT INTO lead_extensions
        (opportunity_doc_entry, customer_card_code, customer_name,
         purchase_type, equipment_interest, source,
         phone, whatsapp_number, email, city, state, pincode, address,
         product1_id, product2_id, category, interest_level, budget_range,
         assigned_to, stage, first_call_route)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `;
    await promiseQuery(req.db.telecaller, insertSql, [
      oppDocEntry,
      cardCode,
      TEST_MODE ? `${TEST_TAG} ${leadName}` : leadName,
      purchaseType || null,
      equipmentInterest || null,
      source || null,
      phoneNumber || null,
      whatsappNumber || null,
      email || null,
      city || null,
      state || null,
      pincode || null,
      address || null,
      product1Id || null,
      product2Id || null,
      category || null,
      interestLevel || null,
      budget || null,
      req.user?.username || ourEmployee || 'unknown',
      'new',
    ]);

    // Sync initial fields to SAP UDFs (non-blocking)
    syncUdfsToSap(oppDocEntry, {
      purchase_type: purchaseType || null,
      equipment_interest: equipmentInterest || null,
      source: source || null,
      city: city || null,
      stage: 'new',
    }).catch(() => {});

    // A fresh lead must be callable immediately — drop its FIRST CONTACT touch-0 as a
    // pending call nudge scheduled NOW so it sits at the top of the rep's Calls Due
    // worklist the moment it's created (not hours later when the gated first-contact
    // worker would otherwise materialise it). Reuses the tested campaign helpers:
    // seedFirstContact creates the campaign state, materializeAndAdvance drops the
    // touch-0 nudge and advances to touch-1 so the worker never double-schedules it.
    // Best-effort — a seeding failure must never fail the lead creation itself.
    try {
      const owner = req.user?.username || ourEmployee || 'unknown';
      const nowIst = toIST().format('YYYY-MM-DD HH:mm:ss');
      await withTransaction(req.db.telecaller, async (tx) => {
        const seed = await seedFirstContact(tx, oppDocEntry);
        if (seed.seeded) {
          await materializeAndAdvance(tx, {
            oppId: oppDocEntry, currentIndex: 0, dueAt: nowIst, assignedTo: owner,
          });
        }
      });
    } catch (e) {
      console.warn(`[createLead] first-contact seed skipped for ${oppDocEntry}:`, e.message);
    }

    res.status(201).json({
      success: true,
      message: 'Lead created',
      data: { opportunityDocEntry: oppDocEntry, cardCode },
    });
  } catch (err) {
    // Unknown SAP state that even the OTH fallback couldn't satisfy → clean 422.
    if (isSapStateError(err.response?.data)) {
      return res.status(422).json({
        success: false,
        error: 'invalid_state',
        message: `State "${state}" is not configured in SAP for Ashva. Please choose a different state.`,
      });
    }
    // Bad ENUM value (e.g. purchaseType) hitting a MySQL ENUM column → 422.
    if (enumValidationError(res, err)) return;
    console.error('createLead error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to create lead',
      error: err.response?.data || err.message,
    });
  }
};

// PATCH /api/telecaller/leads/:id — Amendment 2 (Theme 1): full-field lead edit from
// the cockpit. The rep can edit EVERY contact/interest field (not just stage+notes).
// CRM-only fields are written to lead_extensions (the dashboard's read source); the
// SAP-native contact fields are written THROUGH to the SAP BusinessPartner (awaited,
// decision #1) and the response reports `sapSynced`. A phone change re-seeds phone
// verification (Theme: never bypass the phone gate) — phone_verified is reset so the
// rep re-verifies the new number before calling.
//
// Body accepts any subset of: name, phone, whatsappNumber, email, city, state,
// pincode, address, equipment, source, category, product1Id, product2Id,
// interestLevel, budgetRange, purchaseType.
const EDITABLE_COLUMNS = {
  name: 'customer_name',
  phone: 'phone',
  whatsappNumber: 'whatsapp_number',
  email: 'email',
  city: 'city',
  state: 'state',
  pincode: 'pincode',
  address: 'address',
  equipment: 'equipment_interest',
  source: 'source',
  category: 'category',
  product1Id: 'product1_id',
  product2Id: 'product2_id',
  interestLevel: 'interest_level',
  budgetRange: 'budget_range',
  purchaseType: 'purchase_type',
};

export const updateLead = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const body = req.body || {};

  // Collect only the editable keys the caller actually sent (undefined = leave as-is).
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(EDITABLE_COLUMNS)) {
    if (body[key] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(body[key] === '' ? null : body[key]);
    }
  }
  if (!sets.length) {
    return res.status(400).json({ success: false, message: 'No editable fields supplied' });
  }

  try {
    const [existing] = await promiseQuery(
      req.db.telecaller,
      'SELECT customer_card_code, phone FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
      [oppId],
    );
    if (!existing) return res.status(404).json({ success: false, message: 'Lead not found' });

    // A phone change resets verification — the new number must be re-verified before
    // calling (don't bypass the phone gate). This mirrors the recover-number re-seed
    // intent: the rep verifies, which (when FIRST_CONTACT_AUTOMATION is on) re-seeds
    // first contact.
    const phoneChanged = body.phone !== undefined && body.phone && body.phone !== existing.phone;
    if (phoneChanged) {
      sets.push('phone_verified = FALSE');
    }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET ${sets.join(', ')} WHERE opportunity_doc_entry = ?`,
      [...params, oppId],
    );

    // Write the SAP-native contact fields THROUGH to the BusinessPartner (decision #1),
    // awaited so we can report sapSynced. Non-fatal: the MySQL capture is the dashboard's
    // read source and is already committed.
    let sapSynced = true;
    let sapReason = null;
    const bpPatch = {
      ...(body.name !== undefined ? { CardName: body.name } : {}),
      ...(body.email !== undefined ? { EmailAddress: body.email || null } : {}),
      ...(body.city !== undefined ? { City: body.city } : {}),
      ...(body.phone !== undefined ? { Cellular: body.phone } : {}),
      ...(body.whatsappNumber !== undefined ? { Phone2: body.whatsappNumber } : {}),
      ...(body.address !== undefined ? { Address: body.address } : {}),
      ...(body.pincode !== undefined ? { ZipCode: body.pincode } : {}),
    };
    if (BASE_URL && existing.customer_card_code && Object.keys(bpPatch).length) {
      try {
        await sapRequest({
          dbType: TELECALLER_SAP_DB,
          method: 'patch',
          url: `${BASE_URL}/BusinessPartners('${existing.customer_card_code}')`,
          data: bpPatch,
        });
      } catch (err) {
        sapSynced = false;
        sapReason = err.response?.data?.error?.message?.value || err.message;
        console.warn(`[updateLead] SAP BP patch failed for opp ${oppId} (MySQL saved):`, sapReason);
      }
    }

    res.json({
      success: true,
      message: 'Lead updated',
      data: { opportunityDocEntry: oppId, phoneReset: phoneChanged, sapSynced, ...(sapReason ? { sapReason } : {}) },
    });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('updateLead error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/telecaller/leads/:id/verify-phone — SOP §1: phone verification gate.
export const verifyPhone = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  try {
    const result = await promiseQuery(
      req.db.telecaller,
      'UPDATE lead_extensions SET phone_verified = TRUE WHERE opportunity_doc_entry = ?',
      [oppId],
    );
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
    // P2.3 — phone confirmed → kick off the automated first-contact campaign.
    // Best-effort + idempotent: a seeding hiccup must never fail the verify.
    if (FIRST_CONTACT_AUTOMATION) {
      try {
        await withTransaction(req.db.telecaller, (tx) => seedFirstContact(tx, oppId));
      } catch (e) {
        console.warn('[first-contact] seed skipped:', e.message);
      }
    }
    res.json({ success: true, message: 'Phone verified', data: { opportunityDocEntry: oppId } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/telecaller/leads/:id/hand-back — Sales hands lead back to telecaller.
// Sets stage to 'handed_back' so it appears in the Reactivation queue.
export const handBackLead = async (req, res) => {
  const oppId = Number(req.params.id);
  const { reason } = req.body || {};
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  if (!reason) {
    return res.status(422).json({ success: false, message: 'reason is required' });
  }
  try {
    const result = await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET
         stage = 'handed_back',
         handoff_from = assigned_to,
         assigned_to = ?,
         handed_off_at = NOW(),
         archive_reason = ?
       WHERE opportunity_doc_entry = ?`,
      [req.user?.username || 'unknown', reason, oppId],
    );
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }

    // Push handed_back stage to SAP (non-blocking)
    pushStageToSap(oppId, 'handed_back');

    res.json({ success: true, message: 'Lead handed back to telecaller', data: { opportunityDocEntry: oppId } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/telecaller/leads/:id/unarchive-no-response — one-button revive: bring an
// ARCHIVED lead back into the active pipeline as a NO-RESPONSE lead and flag it for a fresh
// re-qualification. Deliberately minimal ("re-qualify only"): it does NOT re-seed first
// contact, re-enter a drip, or schedule any nudge. The lead's existing no_response attempts
// are left intact, so it re-appears in the No Response queue automatically; requalify_pending
// puts it in the Re-qualification queue; and any inbound WhatsApp replies it received while
// archived surface through the usual reply indicator on the row.
export const unarchiveToNoResponse = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  try {
    const [lead] = await promiseQuery(
      req.db.telecaller,
      `SELECT stage, dormant_since FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
      [oppId],
    );
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    if (lead.dormant_since == null && lead.stage !== 'archived') {
      return res.status(409).json({ success: false, error: 'not_archived', message: 'This lead is not archived.' });
    }

    const result = await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions
          SET stage = 'new',
              dormant_since = NULL,
              archive_reason = NULL,
              reactivate_by = NULL,
              requalify_pending = TRUE,
              requalify_reason = 'Un-archived — re-qualify',
              requalify_at = NOW()
        WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Lead not found' });

    // Mirror the active stage to SAP so the opportunity doesn't stay archived (best-effort).
    pushStageToSap(oppId, 'new');

    res.json({
      success: true,
      message: 'Lead un-archived to No Response and flagged for re-qualification',
      data: { opportunityDocEntry: oppId },
    });
  } catch (err) {
    console.error('unarchiveToNoResponse error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/telecaller/leads/:id/timeline — telecaller/manager/admin can move
// in any direction; salespeople (Track 2) can only escalate urgency (never
// downgrade). SOP §3: "Sales may not extend timelines."
//
// Urgency ranking: higher number = more urgent.
const TIMELINE_URGENCY = { '6_plus_months': 1, '3_months': 2, '1_month': 3 };

export const updateTimeline = async (req, res) => {
  const oppId = Number(req.params.id);
  const { stage } = req.body || {};
  if (!Number.isInteger(oppId) || !stage) {
    return res.status(400).json({ success: false, message: 'opp id and stage are required' });
  }

  const role = req.user?.role;

  // Sales roles (sale_staff / coordinator / sale_head — the live sales system's
  // roles, see D:\sales-final) may only escalate urgency, never downgrade.
  // Only the telecaller side (telecaller/manager/admin) may lengthen a
  // timeline (SOP §3).
  const SALES_ROLES = ['sale_staff', 'coordinator', 'sale_head'];
  if (SALES_ROLES.includes(role)) {
    try {
      const rows = await promiseQuery(
        req.db.telecaller,
        'SELECT timeline FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
        [oppId],
      );
      if (!rows.length) {
        return res.status(404).json({ success: false, message: 'Lead not found' });
      }
      const currentTimeline = rows[0].timeline;
      const currentUrgency = TIMELINE_URGENCY[currentTimeline] || 0;
      const newUrgency = TIMELINE_URGENCY[stage] || 0;

      if (newUrgency < currentUrgency) {
        return res.status(403).json({
          success: false,
          error: 'timeline_downgrade_blocked',
          message: `Salespeople cannot downgrade timeline from "${currentTimeline}" to "${stage}"`,
          currentTimeline,
          requestedTimeline: stage,
        });
      }
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  const sql = 'UPDATE lead_extensions SET timeline = ?, stage = ? WHERE opportunity_doc_entry = ?';
  req.db.telecaller.query(sql, [stage, stage, oppId], (err, result) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Lead not found' });
    res.json({ success: true, message: 'Timeline updated', data: { opportunityDocEntry: oppId, stage } });
  });
};
