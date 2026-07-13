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

const FIRST_CONTACT_AUTOMATION = process.env.FIRST_CONTACT_AUTOMATION === 'true';

const ASHVA_BP_SERIES = 93;
const ASHVA_BP_GROUP_CODE = 100;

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

const isSapStateError = (payload) => {
  const code = payload?.error?.code ?? payload?.code;
  const msg = payload?.error?.message?.value || payload?.error?.message || '';
  return (code === -5002 || code === '-5002') && /State/i.test(String(msg));
};

const INTEREST_LEVEL_CODE = {
  cold: -1,
  warm: 1,
  hot: 2,
  very_hot: 3,
  just_exploring: 5,
};

const BUDGET_BUCKET_TO_AMOUNT = {
  '<5L':   300000,
  '5-10L': 750000,
  '10-25L': 1750000,
  '25L+':  3000000,
};

const toNumericBudget = (raw) => {
  if (raw == null || raw === '') return 0;
  if (typeof raw === 'number') return raw;
  if (BUDGET_BUCKET_TO_AMOUNT[raw] != null) return BUDGET_BUCKET_TO_AMOUNT[raw];

  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
};

let sourceLookupCache = null;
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

  if (Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);

  const lookup = await getSourceLookup();

  if (lookup.byDescription[raw] != null) return lookup.byDescription[raw];

  const norm = normalizeSourceKey(raw);
  if (lookup.byNormalized[norm] != null) return lookup.byNormalized[norm];
  return null;
};

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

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

  const buildBpData = (taxId) => ({
    CardName: TEST_MODE ? `${TEST_TAG} ${name}` : name,
    CardType: 'cCustomer',
    GroupCode: ASHVA_BP_GROUP_CODE,
    Address: address || city || '',
    ZipCode: pincode,
    Currency: 'INR',
    Cellular: phone,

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
      throw err;
    }
  }

  if (isSapDuplicateError(lastError?.response?.data)) {
    try {
      const relookup = await sapRequest({ dbType: TELECALLER_SAP_DB, method: 'get', url: lookupUrl });
      if (relookup.data?.value?.length) {
        return { cardCode: relookup.data.value[0].CardCode, created: false };
      }
    } catch {   }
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

  const interestCode = INTEREST_LEVEL_CODE[interestLevel] ?? Number(interestLevel);
  if (!Number.isInteger(interestCode)) {
    return res.status(400).json({
      success: false,
      message: `Invalid interestLevel "${interestLevel}". Expected one of: ${Object.keys(INTEREST_LEVEL_CODE).join(', ')}`,
    });
  }

  const ownerId = Number.isInteger(Number(ourEmployee)) ? Number(ourEmployee) : null;

  const budgetAmount = toNumericBudget(budget);
  if (!budgetAmount || budgetAmount <= 0) {
    return res.status(422).json({
      success: false,
      message: 'budget is required and must be greater than 0 (e.g. "<5L", "5-10L", "10-25L", "25L+")',
    });
  }

  try {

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

      console.warn(
        `[createLead] No SAP Source matched "${source}". Continuing without Source. ` +
        `Configured sources: ${(sourceLookupCache?.all || []).map((r) => r.Description).join(' | ')}`,
      );
    }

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

    syncUdfsToSap(oppDocEntry, {
      purchase_type: purchaseType || null,
      equipment_interest: equipmentInterest || null,
      source: source || null,
      city: city || null,
      stage: 'new',
    }).catch(() => {});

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

    if (isSapStateError(err.response?.data)) {
      return res.status(422).json({
        success: false,
        error: 'invalid_state',
        message: `State "${state}" is not configured in SAP for Ashva. Please choose a different state.`,
      });
    }

    if (enumValidationError(res, err)) return;
    console.error('createLead error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to create lead',
      error: err.response?.data || err.message,
    });
  }
};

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

    const phoneChanged = body.phone !== undefined && body.phone && body.phone !== existing.phone;
    if (phoneChanged) {
      sets.push('phone_verified = FALSE');
    }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET ${sets.join(', ')} WHERE opportunity_doc_entry = ?`,
      [...params, oppId],
    );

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

    pushStageToSap(oppId, 'handed_back');

    res.json({ success: true, message: 'Lead handed back to telecaller', data: { opportunityDocEntry: oppId } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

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

const TIMELINE_URGENCY = { '6_plus_months': 1, '3_months': 2, '1_month': 3 };

export const updateTimeline = async (req, res) => {
  const oppId = Number(req.params.id);
  const { stage } = req.body || {};
  if (!Number.isInteger(oppId) || !stage) {
    return res.status(400).json({ success: false, message: 'opp id and stage are required' });
  }

  const role = req.user?.role;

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
