import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

const ENABLED = process.env.SAP_PUSH_CALL_ACTIVITIES !== 'false';
const ACTIVITY_TYPE = process.env.SAP_CALL_ACTIVITY_TYPE
  ? Number(process.env.SAP_CALL_ACTIVITY_TYPE)
  : undefined;

const ACTIVITY_ENUM = process.env.SAP_CALL_ACTIVITY_ENUM || 'cn_Conversation';

const OUTCOME_LABEL = {
  no_response: 'No response',
  wrong_number: 'Wrong number',
  not_interested: 'Not interested',
  call_back_requested: 'Call back requested',
  engaged: 'Engaged',
  replied: 'Replied (WhatsApp)',
};

const NO_RESPONSE_EXHAUSTED_AT = 4;

function subOutcomeLabel({ outcome, readyNow, notInterestedReason, callbackAt, attemptNumber }) {
  switch (outcome) {
    case 'engaged':
      return readyNow ? 'Yes, schedule physical meeting' : 'No, nurture (Zoom or drip)';
    case 'not_interested':
      if (notInterestedReason === 'timing_budget') return 'Timing/budget - 6-month nurture + re-qualification';
      if (notInterestedReason === 'already_purchased') return 'Already purchased - 24-month re-touch';
      if (notInterestedReason === 'genuine_no') return 'Genuine no - archive';
      return null;
    case 'call_back_requested':
      return callbackAt ? `Callback scheduled for ${fmtHuman(callbackAt)}` : 'Callback scheduled';
    case 'no_response':
      return attemptNumber >= NO_RESPONSE_EXHAUSTED_AT
        ? 'No answer - exhausted (recovery then archive)'
        : 'No answer - retry';
    case 'wrong_number':
      return 'Wrong number - calling locked';
    case 'replied':
      return 'Replied via WhatsApp';
    default:
      return null;
  }
}

function fmtHuman(when) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return String(when);
  return d.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const sapErr = (err) => err.response?.data?.error?.message?.value || err.message;

function fmt(when) {
  const d = when instanceof Date ? when : new Date(when);
  const date = d.toISOString().slice(0, 10);
  const time = d.toTimeString().slice(0, 5);
  return { date, time };
}

export async function pushAttemptActivity({
  db,
  attemptId,
  oppId,
  cardCode,
  attemptNumber,
  outcome,
  notes,
  attemptedBy,
  attemptedAt = new Date(),
  readyNow = false,
  notInterestedReason = null,
  callbackAt = null,
  route = null,
}) {
  if (!ENABLED || !BASE_URL || !oppId || !cardCode) {
    return { synced: false, skipped: true };
  }

  const markFailed = () => {
    if (db && attemptId) {
      promiseQuery(db, `UPDATE lead_attempts SET sap_sync_status='failed' WHERE id=?`, [attemptId])
        .catch(() => {});
    }
  };

  try {

    let opp = {};
    let stageLineNum;
    let handledBy;
    try {
      const oppRes = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'get',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
      });
      opp = oppRes.data || {};
      const lines = opp.SalesOpportunitiesLines || [];

      const current =
        lines.find((l) => l.LineNum === opp.CurrentStageNo) || lines[lines.length - 1];
      stageLineNum = current?.LineNum;
      handledBy = current?.SalesPerson;
    } catch (err) {
      console.warn(`[sap-activity] opp ${oppId} line fetch failed:`, sapErr(err));
    }

    const { date, time } = fmt(attemptedAt);

    const outcomeLabel = OUTCOME_LABEL[outcome] || outcome;
    const disposition = subOutcomeLabel({ outcome, readyNow, notInterestedReason, callbackAt, attemptNumber });
    const headline = disposition ? `${outcomeLabel}: ${disposition}` : outcomeLabel;
    const routeLine = route ? `Routed to: ${route}` : null;

    const payload = {
      CardCode: cardCode,
      Activity: ACTIVITY_ENUM,
      ...(ACTIVITY_TYPE !== undefined ? { ActivityType: ACTIVITY_TYPE } : {}),
      Subject: `Call #${attemptNumber} - ${outcomeLabel}`.slice(0, 50),
      Details: headline.slice(0, 50),
      Notes: [
        `Call #${attemptNumber} outcome: ${headline}`,
        routeLine,
        notes,
        `Logged by ${attemptedBy || 'unknown'} via Ashva CRM`,
      ]
        .filter(Boolean)
        .join('\n'),
      ActivityDate: date,
      ActivityTime: time,
      Closed: 'tYES',
      SalesOpportunityId: oppId,
      ...(stageLineNum != null ? { SalesOpportunityLine: stageLineNum } : {}),
      ...(handledBy ? { HandledBy: handledBy } : {}),
    };

    let created = null;
    let lastErr = null;
    let oppLinked = payload.SalesOpportunityId !== undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        created = await sapRequest({
          dbType: TELECALLER_SAP_DB,
          method: 'post',
          url: `${BASE_URL}/Activities`,
          data: payload,
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const msg = sapErr(err) || '';
        let fixed = false;

        const propM = msg.match(/Property '([^']+)'/i);
        if (propM && payload[propM[1]] !== undefined) {
          if (propM[1] === 'SalesOpportunityId' || propM[1] === 'SalesOpportunityLine') oppLinked = false;
          delete payload[propM[1]];
          fixed = true;
        } else if ((msg.includes('User does not exist') || msg.includes('AttendUser')) && payload.HandledBy != null) {
          delete payload.HandledBy; fixed = true;
        } else if ((msg.includes('activity type') || msg.includes('CntctType')) && payload.ActivityType !== undefined) {
          delete payload.ActivityType; fixed = true;
        }
        if (!fixed) break;
        console.warn(`[sap-activity] retry ${attempt + 1} after SAP error: ${msg}`);
      }
    }
    if (!created) throw lastErr || new Error('activity create failed');

    const activityCode = created.data?.ActivityCode ?? created.data?.ClgCode ?? null;

    if (db && attemptId) {
      await promiseQuery(
        db,
        `UPDATE lead_attempts
            SET sap_activity_code=?, sap_sync_status='synced', sap_synced_at=NOW()
          WHERE id=?`,
        [activityCode, attemptId],
      );
    }
    return { synced: true, activityCode, oppLinked };
  } catch (err) {
    const message = sapErr(err);
    console.warn(
      `[sap-activity] push failed for opp ${oppId} (attempt #${attemptNumber}):`,
      message,
    );
    markFailed();
    return { synced: false, error: message };
  }
}
