// Lead closure — Phase 6 (SOP Section 9).
//
// PUT /leads/:id/close — outcome-specific validation:
//   WON:  signed_quote (file), advance_payment_proof (file), dispatch_date, installation_date
//   LOST: lost_reason, competitor_name?, price_gap_range?, reactivation_flag?
//
// WON  → creates SAP Sales Order
// LOST → updates SAP Opportunity stage; if reactivation_flag → auto-move to 6_plus_month

import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { PROOFS_PUBLIC_PREFIX } from '../../../config/upload.js';

const BASE_URL = process.env.BASE_URL;
// SAP U_* UDFs (U_CrmStage, U_CompetitorEval, U_LostReason) must be pre-created
// in Ashva. Until then, including them makes SAP reject the whole PATCH so the
// standard closure fields (Status/ClosingPercentage) never apply. Gate them.
const SAP_SYNC_UDFS = process.env.SAP_SYNC_UDFS === 'true';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const VALID_LOST_REASONS = [
  'price', 'timing', 'competitor', 'features', 'budget',
  'no_response', 'went_local', 'other',
];
const VALID_PRICE_GAPS = ['<5%', '5-10%', '10-20%', '>20%'];

export const closeLead = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  const { outcome } = req.body || {};
  if (!outcome || !['won', 'lost'].includes(outcome)) {
    return res.status(422).json({ success: false, message: 'outcome must be "won" or "lost"' });
  }

  try {
    // Check lead exists
    const [ext] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM lead_extensions WHERE opportunity_doc_entry = ?',
      [oppId],
    );
    if (!ext) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }

    // Check not already closed
    const [existingClosure] = await promiseQuery(
      req.db.telecaller,
      'SELECT id FROM closure_records WHERE opportunity_doc_entry = ?',
      [oppId],
    );
    if (existingClosure) {
      return res.status(409).json({ success: false, message: 'Lead already closed' });
    }

    if (outcome === 'won') {
      return await handleWon(req, res, oppId, ext);
    } else {
      return await handleLost(req, res, oppId, ext);
    }
  } catch (err) {
    console.error('closeLead error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── WON ─────────────────────────────────────────────────────────────
async function handleWon(req, res, oppId, ext) {
  const { dispatchDate, installationDate } = req.body || {};

  // File uploads: signedQuote + advancePaymentProof
  const signedQuoteFile = req.files?.signedQuote?.[0];
  const paymentProofFile = req.files?.advancePaymentProof?.[0];

  if (!signedQuoteFile) {
    return res.status(422).json({ success: false, message: 'Signed quote file is required for WON' });
  }
  if (!paymentProofFile) {
    return res.status(422).json({ success: false, message: 'Advance payment proof is required for WON' });
  }
  if (!dispatchDate) {
    return res.status(422).json({ success: false, message: 'dispatchDate is required for WON' });
  }
  if (!installationDate) {
    return res.status(422).json({ success: false, message: 'installationDate is required for WON' });
  }

  const signedQuoteUrl = `${PROOFS_PUBLIC_PREFIX}/${signedQuoteFile.filename}`;
  const paymentProofUrl = `${PROOFS_PUBLIC_PREFIX}/${paymentProofFile.filename}`;

  // Try to create SAP Sales Order
  let sapDocEntry = null;
  try {
    // Get latest quotation for line items
    const [latestQuote] = await promiseQuery(
      req.db.telecaller,
      `SELECT * FROM quotations
       WHERE opportunity_doc_entry = ? AND is_latest = TRUE
       ORDER BY created_at DESC LIMIT 1`,
      [oppId],
    );

    if (latestQuote) {
      const lineItems = await promiseQuery(
        req.db.telecaller,
        'SELECT * FROM quotation_line_items WHERE quotation_id = ? ORDER BY line_number',
        [latestQuote.id],
      );

      const sapPayload = {
        CardCode: latestQuote.customer_card_code || ext.customer_card_code,
        DocDueDate: dispatchDate,
        Comments: `CRM Closure — WON. Quote: ${latestQuote.quote_number}`,
        DocumentLines: lineItems.map((item) => ({
          ItemCode: item.item_code,
          Quantity: item.quantity,
          UnitPrice: parseFloat(item.unit_price),
          ...(item.tax_group ? { VatGroup: item.tax_group } : {}),
        })),
      };

      const sapResp = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'post',
        url: `${BASE_URL}/Orders`,
        data: sapPayload,
      });
      sapDocEntry = sapResp.data?.DocEntry || null;
    }
  } catch (sapErr) {
    console.warn('closeLead WON: SAP Sales Order failed (non-blocking):', sapErr.response?.data || sapErr.message);
  }

  // Insert closure record
  await promiseQuery(
    req.db.telecaller,
    `INSERT INTO closure_records
       (opportunity_doc_entry, outcome, signed_quote_url, advance_payment_proof_url,
        dispatch_date, installation_date, sap_order_doc_entry, closed_by)
     VALUES (?, 'won', ?, ?, ?, ?, ?, ?)`,
    [oppId, signedQuoteUrl, paymentProofUrl, dispatchDate, installationDate, sapDocEntry, req.user?.username || 'unknown'],
  );

  // Update lead stage
  await promiseQuery(
    req.db.telecaller,
    `UPDATE lead_extensions SET stage = 'closed_won' WHERE opportunity_doc_entry = ?`,
    [oppId],
  );

  // Enrich SAP Opportunity with WON closure data (non-blocking)
  const wonToday = new Date().toISOString().split('T')[0];
  sapRequest({
    dbType: TELECALLER_SAP_DB,
    method: 'patch',
    url: `${BASE_URL}/SalesOpportunities(${oppId})`,
    data: {
      ClosingPercentage: 100,
      PredictedClosingDate: wonToday,
      Remarks: `WON | Dispatch: ${dispatchDate} | Installation: ${installationDate}`,
      ...(SAP_SYNC_UDFS ? { U_CrmStage: 'closed_won' } : {}),
    },
  }).catch((err) => {
    console.warn('[sap-closure] WON patch failed:', err.response?.data?.error?.message?.value || err.message);
  });

  res.json({
    success: true,
    message: 'Lead closed — WON',
    data: {
      opportunityDocEntry: oppId,
      outcome: 'won',
      sapOrderDocEntry: sapDocEntry,
      signedQuoteUrl,
      paymentProofUrl,
    },
  });
}

// ── LOST ────────────────────────────────────────────────────────────
async function handleLost(req, res, oppId, ext) {
  const { lostReason, competitorName, priceGapRange, reactivationFlag, notes } = req.body || {};

  if (!lostReason || !VALID_LOST_REASONS.includes(lostReason)) {
    return res.status(422).json({
      success: false,
      message: `lostReason is required — one of: ${VALID_LOST_REASONS.join(', ')}`,
    });
  }
  // SOP §8: competitor_name and price_gap_range are required for LOST closure
  // ONLY when the lost reason is 'competitor' or 'price'. For the other reasons
  // (timing, features, budget, no_response, went_local, other) they are optional,
  // so those reasons can actually be submitted (they stored as NULL below).
  const needsCompetitor = lostReason === 'competitor' || lostReason === 'price';
  if (needsCompetitor && !competitorName) {
    return res.status(422).json({
      success: false,
      message: 'competitorName is required for competitor/price LOST closure',
    });
  }
  if (needsCompetitor && (!priceGapRange || !VALID_PRICE_GAPS.includes(priceGapRange))) {
    return res.status(422).json({
      success: false,
      message: `priceGapRange is required — one of: ${VALID_PRICE_GAPS.join(', ')}`,
    });
  }
  // If priceGapRange is supplied for any other reason, it must still be valid.
  if (priceGapRange && !VALID_PRICE_GAPS.includes(priceGapRange)) {
    return res.status(422).json({
      success: false,
      message: `priceGapRange must be one of: ${VALID_PRICE_GAPS.join(', ')}`,
    });
  }

  // NOTE: declare reactivate BEFORE it is used. It was previously read inside
  // the SAP patch payload below while declared further down — a temporal-dead-
  // zone ReferenceError that crashed every LOST closure.
  const reactivate = reactivationFlag === true || reactivationFlag === 'true';
  const newStage = reactivate ? 'six_month_funnel' : 'closed_lost';

  // Write the CRM closure record + stage FIRST (system of record), then enrich
  // SAP. Doing SAP before the DB writes risked marking the opportunity Lost in
  // SAP while the CRM recorded nothing if a later step failed.
  await promiseQuery(
    req.db.telecaller,
    `INSERT INTO closure_records
       (opportunity_doc_entry, outcome, lost_reason, competitor_name,
        price_gap_range, reactivation_flag, closed_by)
     VALUES (?, 'lost', ?, ?, ?, ?, ?)`,
    [oppId, lostReason, competitorName || null, priceGapRange || null, reactivate, req.user?.username || 'unknown'],
  );

  await promiseQuery(
    req.db.telecaller,
    `UPDATE lead_extensions SET stage = ? WHERE opportunity_doc_entry = ?`,
    [newStage, oppId],
  );

  // Enrich SAP Opportunity with full LOST closure data (non-blocking, best-effort).
  // ClosingPercentage is the valid SAP SalesOpportunities field (NOT SalesProbability).
  const lostToday = new Date().toISOString().split('T')[0];
  sapRequest({
    dbType: TELECALLER_SAP_DB,
    method: 'patch',
    url: `${BASE_URL}/SalesOpportunities(${oppId})`,
    data: {
      Status: 'sos_Lost',
      Reason: lostReason,
      ClosingPercentage: 0,
      PredictedClosingDate: lostToday,
      Remarks: `LOST — ${lostReason} | Competitor: ${competitorName} | Gap: ${priceGapRange}${notes ? ` | Notes: ${notes}` : ''}`,
      ...(SAP_SYNC_UDFS ? { U_CrmStage: newStage, U_CompetitorEval: competitorName, U_LostReason: lostReason } : {}),
    },
  }).catch((err) => {
    console.warn('[sap-closure] LOST patch failed:', err.response?.data?.error?.message?.value || err.message);
  });

  res.json({
    success: true,
    message: reactivate
      ? 'Lead closed — LOST (moved to 6-month reactivation funnel)'
      : 'Lead closed — LOST',
    data: {
      opportunityDocEntry: oppId,
      outcome: 'lost',
      stage: newStage,
      reactivationFlag: reactivate,
    },
  });
}

// ── GET /leads/:id/closure ──────────────────────────────────────────
export const getClosureRecord = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  try {
    const [record] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM closure_records WHERE opportunity_doc_entry = ?',
      [oppId],
    );

    res.json({ success: true, data: record || null });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
