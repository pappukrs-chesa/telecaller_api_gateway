// Single qualification (Amendment 2, Theme 3 — collapse rapid + full into ONE bar).
//
//   PUT /api/telecaller/leads/:id/qualify
//
// Amendment 2 drops the two-stage rapid/full split: there is now ONE qualification
// with the UNION of all fields, all mandatory, landing the lead at a single
// 'qualified' stage. The SAP-native side (PredictedClosingDate + Competitors + stage)
// is written AWAITED (decision #1) and the response reports `sapSynced` so the rep
// sees a re-sync warning on failure — the MySQL qualification capture always commits
// (CRM-side source of truth), so a flaky Ashva never loses the rep's work.
//
// Re-qualification: when a lead was flagged `requalify_pending`, the predicted close is
// floored at >= 6 months out (REQUAL_MIN_CLOSE_MONTHS) per Amendment 2 Theme 5, and the
// pending flag is cleared on completion.

import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { syncUdfsToSap } from '../../../utils/sapUdfSync.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';
import { enumValidationError } from '../../../utils/dbErrors.js';
import { sapErrorMessage } from '../../../services/sapWriteErrors.js';

const BASE_URL = process.env.BASE_URL;
const REQUAL_MIN_CLOSE_MONTHS = 6; // Amendment 2 Theme 5 — re-qualified lead closes >= 6mo out.

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Frontend timeline bucket → closing-date offset (days) for the SAP predicted close.
const TIMELINE_TO_DAYS = {
  '1_month':       30,
  '3_months':      90,
  '6_plus_months': 180,
  // singular variants tolerated
  '3_month':       90,
  '6_plus_month':  180,
};

const ymd = (d) => d.toISOString().slice(0, 10);

/**
 * NULL out every captured qualification field for a lead. Used by re-qualification
 * (start fresh — "never carry stale data forward") and by manual drip exit (the lead
 * drops back to unqualified). Does NOT touch stage — the caller sets that.
 * @param {object} q  promiseQuery-bound pool runner: (sql, params) => Promise
 */
export const clearQualification = (run, oppId) =>
  run(
    `UPDATE lead_extensions SET
        decision_maker = NULL,
        dentist_type = NULL,
        practice_type = NULL,
        budget_range = NULL,
        timeline = NULL,
        competitor_evaluated = NULL,
        funding_method = NULL,
        purchase_type_class = NULL,
        first_call_route = 'pending'
      WHERE opportunity_doc_entry = ?`,
    [oppId],
  );

/**
 * PUT /leads/:id/qualify — the single qualification bar.
 */
export const qualifyLead = async (req, res) => {
  const oppId = Number(req.params.id);
  const {
    decisionMaker, dentistType, practiceType,
    timeline, timelineBucket, budgetRange, competitors,
    fundingMethod, purchaseType, phoneVerified, route,
  } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  // The union bar — ALL fields mandatory (decision #3). `timeline`/`timelineBucket`
  // are accepted interchangeably; phoneVerified must be explicitly true.
  const tl = timeline || timelineBucket;
  const required = {
    decisionMaker, dentistType, practiceType,
    timeline: tl, budgetRange, competitors,
    fundingMethod, purchaseType, route,
  };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  if (phoneVerified !== true && phoneVerified !== 1 && phoneVerified !== '1' && phoneVerified !== 'true') {
    missing.push('phoneVerified');
  }
  if (missing.length) {
    return res.status(422).json({
      success: false, error: 'qualification_incomplete',
      message: 'All qualification fields are required.', missingFields: missing,
    });
  }

  try {
    // Was this a re-qualification? (drives the >= 6-month predicted-close floor.)
    const [pre] = await promiseQuery(
      req.db.telecaller,
      `SELECT requalify_pending FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
      [oppId],
    );
    if (!pre) return res.status(404).json({ success: false, message: 'Lead not found' });
    const wasRequal = !!pre.requalify_pending;

    // Predicted close from the timeline bucket, floored at +6mo on re-qualification.
    const days = TIMELINE_TO_DAYS[tl] || 30;
    let predicted = new Date(Date.now() + days * 86_400_000);
    if (wasRequal) {
      const floor = new Date();
      floor.setMonth(floor.getMonth() + REQUAL_MIN_CLOSE_MONTHS);
      if (predicted < floor) predicted = floor;
    }
    const predictedClose = ymd(predicted);

    // ONE MySQL write: all union fields, the single 'qualified' stage, the predicted-
    // close cache, and clear the re-qual flag. Stage only advances from pre-meeting
    // states so we never regress a lead already in a meeting/handover/closed state.
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET
         decision_maker = ?,
         dentist_type = ?,
         practice_type = ?,
         budget_range = ?,
         timeline = ?,
         competitor_evaluated = ?,
         funding_method = ?,
         purchase_type_class = ?,
         purchase_type = COALESCE(purchase_type, ?),
         phone_verified = 1,
         first_call_route = ?,
         predicted_closing_date = ?,
         requalify_pending = 0,
         stage = CASE WHEN stage IN ('new','unqualified','rapid_qualified','full_qualified','requalification','six_month_funnel')
                      THEN 'qualified' ELSE stage END
       WHERE opportunity_doc_entry = ?`,
      [
        decisionMaker, dentistType, practiceType, budgetRange, tl,
        competitors, fundingMethod, purchaseType, purchaseType,
        route, predictedClose, oppId,
      ],
    );

    // SAP-native write-through (decision #1): predicted close + competitors + stage,
    // AWAITED. The MySQL capture above is already committed, so on a SAP failure we
    // report sapSynced=false (rep re-syncs) rather than losing the qualification.
    let sapSynced = true;
    let sapReason = null;
    if (BASE_URL) {
      try {
        await sapRequest({
          dbType: TELECALLER_SAP_DB,
          method: 'patch',
          url: `${BASE_URL}/SalesOpportunities(${oppId})`,
          data: {
            PredictedClosingDate: predictedClose,
            SalesOpportunitiesCompetitors: [{ RowNum: 0, Competitor: competitors }],
          },
        });
        const stageOk = await pushStageToSap(oppId, 'qualified');
        if (!stageOk) { sapSynced = false; sapReason = 'Stage push to SAP failed'; }
      } catch (err) {
        sapSynced = false;
        sapReason = sapErrorMessage(err);
        console.warn(`[qualify] SAP push failed for opp ${oppId} (MySQL saved):`, sapReason);
      }
    }

    // UDF sync (non-blocking, gated by SAP_SYNC_UDFS) — best-effort mirror of the
    // captured fields onto the opportunity UDFs.
    syncUdfsToSap(oppId, {
      phone_verified: true,
      decision_maker: decisionMaker,
      dentist_type: dentistType,
      practice_type: practiceType,
      budget_range: budgetRange,
      funding_method: fundingMethod,
      purchase_type: purchaseType,
    });

    res.json({
      success: true,
      message: 'Qualification saved',
      data: {
        opportunityDocEntry: oppId,
        stage: 'qualified',
        route,
        predictedClosingDate: predictedClose,
        wasRequalification: wasRequal,
        sapSynced,
        ...(sapReason ? { sapReason } : {}),
      },
    });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('qualifyLead error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
