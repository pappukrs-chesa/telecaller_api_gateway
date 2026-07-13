import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { syncUdfsToSap } from '../../../utils/sapUdfSync.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';
import { enumValidationError } from '../../../utils/dbErrors.js';
import { sapErrorMessage } from '../../../services/sapWriteErrors.js';

const BASE_URL = process.env.BASE_URL;
const REQUAL_MIN_CLOSE_MONTHS = 6;

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const TIMELINE_TO_DAYS = {
  '1_month':       30,
  '3_months':      90,
  '6_plus_months': 180,

  '3_month':       90,
  '6_plus_month':  180,
};

const ymd = (d) => d.toISOString().slice(0, 10);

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

    const [pre] = await promiseQuery(
      req.db.telecaller,
      `SELECT requalify_pending FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
      [oppId],
    );
    if (!pre) return res.status(404).json({ success: false, message: 'Lead not found' });
    const wasRequal = !!pre.requalify_pending;

    const days = TIMELINE_TO_DAYS[tl] || 30;
    let predicted = new Date(Date.now() + days * 86_400_000);
    if (wasRequal) {
      const floor = new Date();
      floor.setMonth(floor.getMonth() + REQUAL_MIN_CLOSE_MONTHS);
      if (predicted < floor) predicted = floor;
    }
    const predictedClose = ymd(predicted);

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
