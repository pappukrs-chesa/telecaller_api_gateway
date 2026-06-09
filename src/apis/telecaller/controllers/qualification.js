// Rapid + full qualification (Track1 §4.2, §8 Day 2 / Day 5).
//
//   POST /api/telecaller/leads/:id/rapid-qualify
//   PUT  /api/telecaller/leads/:id/full-qualify
//
// Both endpoints update lead_extensions. full-qualify also pushes back into
// SAP for the closing-date + competitors fields per the spec.

import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { syncUdfsToSap } from '../../../utils/sapUdfSync.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';
import { enumValidationError } from '../../../utils/dbErrors.js';

const BASE_URL = process.env.BASE_URL;

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Maps the frontend timeline buckets to a closing-date offset for SAP.
const TIMELINE_TO_DAYS = {
  '1_month':       30,
  '3_months':      90,
  '6_plus_months': 180,
};

export const rapidQualify = async (req, res) => {
  const oppId = Number(req.params.id);
  const {
    phoneVerified, dentistType, practiceType, timeline,
    budgetRange, routeSelection, city,
    competitorEvaluated, purchaseTypeClass,
  } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  if (!routeSelection) {
    return res.status(400).json({ success: false, message: 'routeSelection is required' });
  }

  try {
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET
         phone_verified = COALESCE(?, phone_verified),
         dentist_type = ?,
         practice_type = ?,
         budget_range = ?,
         timeline = ?,
         competitor_evaluated = ?,
         purchase_type_class = ?,
         first_call_route = ?,
         stage = CASE WHEN stage = 'new' THEN 'rapid_qualified' ELSE stage END
       WHERE opportunity_doc_entry = ?`,
      [
        // Only change phone_verified when the caller explicitly sends it —
        // otherwise COALESCE keeps the existing value (rapid-qualify used to
        // silently reset a verified lead to unverified).
        phoneVerified === undefined ? null : (phoneVerified ? 1 : 0),
        dentistType || null,
        practiceType || null,
        budgetRange || null,
        timeline || null,
        competitorEvaluated || null,
        purchaseTypeClass || null,
        routeSelection,
        oppId,
      ],
    );

    // Sync UDFs + stage to SAP (both non-blocking)
    syncUdfsToSap(oppId, {
      phone_verified: !!phoneVerified,
      dentist_type: dentistType,
      practice_type: practiceType,
      budget_range: budgetRange,
      purchase_type: purchaseTypeClass,
    });
    pushStageToSap(oppId, 'rapid_qualified');

    res.json({
      success: true,
      message: 'Rapid qualification saved',
      data: { opportunityDocEntry: oppId, route: routeSelection },
    });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('rapidQualify error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const fullQualify = async (req, res) => {
  const oppId = Number(req.params.id);
  const {
    decisionMaker, timelineBucket, budgetRange, competitors,
    fundingMethod, dentistType, practiceType,
  } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  const required = { decisionMaker, timelineBucket, budgetRange, competitors, fundingMethod, dentistType, practiceType };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    return res.status(422).json({ success: false, message: 'Missing required fields', missingFields: missing });
  }

  try {
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET
         decision_maker = ?,
         budget_range = ?,
         funding_method = ?,
         dentist_type = ?,
         practice_type = ?,
         competitor_evaluated = ?,
         timeline = ?,
         stage = CASE WHEN stage IN ('new','rapid_qualified') THEN 'full_qualified' ELSE stage END
       WHERE opportunity_doc_entry = ?`,
      [decisionMaker, budgetRange, fundingMethod, dentistType, practiceType, competitors, timelineBucket, oppId],
    );

    // Push ClosingDate + Competitors back to SAP. Failures here shouldn't
    // wipe out the MySQL update — we log and continue.
    try {
      const days = TIMELINE_TO_DAYS[timelineBucket] || 30;
      const closingDate = new Date(Date.now() + days * 86400000).toISOString();
      await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'patch',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
        data: {
          PredictedClosingDate: closingDate,
          // Competitors live on OPR3 lines in SAP; structure mirrors what
          // chesa_api_gateway uses for the same field elsewhere.
          SalesOpportunitiesCompetitors: [
            { RowNum: 0, Competitor: competitors },
          ],
        },
      });
    } catch (sapErr) {
      console.warn('fullQualify: SAP patch failed, MySQL state still saved:', sapErr.response?.data || sapErr.message);
    }

    // Sync UDFs + stage to SAP (both non-blocking)
    syncUdfsToSap(oppId, {
      decision_maker: decisionMaker,
      dentist_type: dentistType,
      practice_type: practiceType,
      budget_range: budgetRange,
      funding_method: fundingMethod,
    });
    pushStageToSap(oppId, 'full_qualified');

    res.json({ success: true, message: 'Full qualification saved', data: { opportunityDocEntry: oppId } });
  } catch (err) {
    if (enumValidationError(res, err)) return;
    console.error('fullQualify error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
