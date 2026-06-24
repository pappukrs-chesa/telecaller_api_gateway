// SAP Stage Sync utility — Phase 2.
//
// Pushes the current CRM stage to SAP SalesOpportunities on every
// stage transition. Updates SalesProbability (header level) and the
// U_CrmStage UDF so SAP pipeline reports stay in sync with the dashboard.
//
// Non-blocking: fires-and-forgets. A SAP failure logs a warning but
// never breaks the MySQL-side state that was already committed.

import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;
// U_CrmStage is a SAP User-Defined Field that must be pre-created in Ashva
// (Tools → Customization → User-Defined Fields on Sales Opportunities). Until it
// exists, including it makes SAP reject the whole PATCH ("Property 'U_CrmStage'
// ... is invalid") so even ClosingPercentage fails to sync. Set SAP_SYNC_UDFS=true
// once the UDFs are created.
const SYNC_UDFS = process.env.SAP_SYNC_UDFS === 'true';
// Issue 4 — push the drip lead's projected completion date to the SAP opportunity.
// Phase-0 probe on Ashva (2026-06-23) confirmed SalesOpportunities has NO `CloseDate`
// property — the predicted-close field is `PredictedClosingDate` (and `ClosingDate`
// is the actual close, set at win/loss). So we write PredictedClosingDate. Default
// OFF (same caution as SAP_SYNC_UDFS): enable SAP_SYNC_CLOSE_DATE=true at go-live.
const SYNC_CLOSE_DATE = process.env.SAP_SYNC_CLOSE_DATE === 'true';

// CRM stage → SAP SalesProbability (header field).
// StageKey lives on SalesOpportunitiesLines — we don't rewrite lines here.
const STAGE_PROBABILITY = {
  new:                        10,
  rapid_qualified:            20,
  full_qualified:             35,
  zoom_meeting_done:          50,
  physical_meeting_scheduled: 65,
  sales_handover:             75,
  quotation_sent:             85,
  six_month_funnel:           15,
  handed_back:                10,
  requalification:            20,   // P3.6 — re-surfaced lead, fresh re-qualification
  archived:                    0,   // P3.6 — filed (no response / not interested / exhausted)
  closed_won:                100,
  closed_lost:                  0,
};

/**
 * Push stage change to SAP SalesOpportunities. Updates SalesProbability + U_CrmStage
 * UDF in a single PATCH.
 *
 * Amendment 2 (Phase 1): this is now AWAITABLE and returns whether SAP accepted the
 * write. It is still safe to call un-awaited (legacy fire-and-forget callers): the
 * returned promise resolves false on failure and never rejects, so an un-awaited call
 * can't crash the request. Callers that want write-through semantics should `await`
 * the boolean and surface `sapSynced` to the rep.
 *
 * @param {number} opportunityDocEntry — SAP Opportunity DocEntry
 * @param {string} stage              — CRM stage string
 * @returns {Promise<boolean>}
 */
export async function pushStageToSap(opportunityDocEntry, stage) {
  if (!opportunityDocEntry || !BASE_URL) return false;

  const probability = STAGE_PROBABILITY[stage];
  const payload = {
    ...(SYNC_UDFS ? { U_CrmStage: stage } : {}),
    ...(probability !== undefined ? { ClosingPercentage: probability } : {}),
  };
  if (Object.keys(payload).length === 0) return false;

  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${opportunityDocEntry})`,
      data: payload,
    });
    return true;
  } catch (err) {
    console.warn(
      `[sap-stage] Push failed for opp ${opportunityDocEntry} (stage=${stage}):`,
      err.response?.data?.error?.message?.value || err.message,
    );
    return false;
  }
}

/**
 * Push the projected nurture-completion date to SAP SalesOpportunities
 * `PredictedClosingDate` — fire-and-forget. No-op unless BASE_URL is configured AND
 * SAP_SYNC_CLOSE_DATE=true, so it can never break the committed MySQL state and stays
 * inert until enabled. (Ashva has no `CloseDate` property — see Phase-0 note above.)
 *
 * @param {number} opportunityDocEntry — SAP Opportunity DocEntry
 * @param {string} closeDate           — 'YYYY-MM-DD'
 */
export async function pushCloseDateToSap(opportunityDocEntry, closeDate) {
  if (!opportunityDocEntry || !BASE_URL || !SYNC_CLOSE_DATE || !closeDate) return false;

  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${opportunityDocEntry})`,
      data: { PredictedClosingDate: closeDate },
    });
    return true;
  } catch (err) {
    console.warn(
      `[sap-closedate] Push failed for opp ${opportunityDocEntry} (PredictedClosingDate=${closeDate}):`,
      err.response?.data?.error?.message?.value || err.message,
    );
    return false;
  }
}

/**
 * Push a telecaller-entered predicted closing date to SAP — UNGATED (the rep selects
 * it on every call attempt, so it always pushes when SAP is configured, regardless of
 * SAP_SYNC_CLOSE_DATE). Awaited by the caller so the attempt response can report
 * whether SAP accepted it; resolves true on success, false on any SAP error (the
 * MySQL write is the source of truth and is never blocked).
 *
 * @param {number} opportunityDocEntry — SAP Opportunity DocEntry
 * @param {string} closeDate           — 'YYYY-MM-DD'
 * @returns {Promise<boolean>}
 */
export async function pushPredictedClosingDate(opportunityDocEntry, closeDate) {
  if (!opportunityDocEntry || !BASE_URL || !closeDate) return false;
  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${opportunityDocEntry})`,
      data: { PredictedClosingDate: closeDate },
    });
    return true;
  } catch (err) {
    console.warn(
      `[sap-predicted-close] Push failed for opp ${opportunityDocEntry} (date=${closeDate}):`,
      err.response?.data?.error?.message?.value || err.message,
    );
    return false;
  }
}
