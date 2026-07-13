import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

const SYNC_UDFS = process.env.SAP_SYNC_UDFS === 'true';

const SYNC_CLOSE_DATE = process.env.SAP_SYNC_CLOSE_DATE === 'true';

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
  requalification:            20,
  archived:                    0,
  closed_won:                100,
  closed_lost:                  0,
};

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
