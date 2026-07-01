// SAP Call-Activity Sync — logs each telecaller call attempt into SAP as a
// Conversation Activity (OCLG) on the lead's SalesOpportunity. (This B1 version's
// BoActivities enum has no 'cn_PhoneCall', so a call = cn_Conversation; the call
// outcome is carried in the activity's Details/Notes.)
//
// Mirrors the fire-and-forget posture of sapStageSync.js: a SAP failure logs a
// warning and flips the row to sap_sync_status='failed', but NEVER throws — the
// MySQL lead_attempts row is already committed and the rep's flow is untouched.
//
// Gating (Amendment 2 — "direct push, no sync"): this pushes LIVE on every logged
// call by DEFAULT now. Set SAP_PUSH_CALL_ACTIVITIES=false on the server to opt out
// (e.g. if Ashva's Activities entity ever rejects the payload). It stays fully
// non-fatal — a SAP failure never blocks the committed call log.
//   SAP_PUSH_CALL_ACTIVITIES=false  — kill switch. Anything else ⇒ enabled.
//   SAP_CALL_ACTIVITY_TYPE=<int>    — optional OCLT subject code for the activity
//                                     (discover via GET {BASE_URL}/ActivityTypes).
//   SAP_CALL_ACTIVITY_ENUM=<name>   — optional BoActivities override (default below).
//
// Stage linking lives on the ACTIVITY side. The opportunity stage line (OPR1) has
// NO activity column (verified live: its fields are LineNum/StageKey/PercentageRate/…),
// so we link via the Activity entity's SalesOpportunityId + SalesOpportunityLine —
// that pins the call onto the opportunity's current stage (the "Activities" arrow on
// the Stages tab). We GET the opportunity once to read the current stage line
// (CurrentStageNo → LineNum) and its SalesPerson (for HandledBy). The create is
// self-healing — if SAP rejects any one property it strips just that field and
// retries — mirroring chesa_api_gateway's proven PostActivity.

import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;
// Live push is ON by default — only an explicit 'false' disables it.
const ENABLED = process.env.SAP_PUSH_CALL_ACTIVITIES !== 'false';
const ACTIVITY_TYPE = process.env.SAP_CALL_ACTIVITY_TYPE
  ? Number(process.env.SAP_CALL_ACTIVITY_TYPE)
  : undefined;
// BoActivities enum value for a call. This B1 version has NO 'cn_PhoneCall' —
// valid names are cn_Conversation / cn_Meeting / cn_Task / cn_Other / cn_Note /
// cn_Campaign. A call is a Conversation (the outcome is in Details/Notes).
// Override with SAP_CALL_ACTIVITY_ENUM if your instance differs.
const ACTIVITY_ENUM = process.env.SAP_CALL_ACTIVITY_ENUM || 'cn_Conversation';

// Human-readable outcome → activity subject text (matches the UI OUTCOME_CONFIG).
const OUTCOME_LABEL = {
  no_response: 'No response',
  wrong_number: 'Wrong number',
  not_interested: 'Not interested',
  call_back_requested: 'Call back requested',
  engaged: 'Engaged',
  replied: 'Replied (WhatsApp)',
};

const NO_RESPONSE_EXHAUSTED_AT = 4;

// Sub-outcome (the routing SUB-DECISION the rep made on this call) → human text that mirrors
// the UI outcome-flow titles. This is what the SAP activity content must spell out beyond the
// bare outcome — e.g. Engaged → "Yes, schedule physical meeting" vs "No, nurture drip".
// ASCII-only separators so any B1 instance renders it cleanly.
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

// Readable date-time for a callback (ASCII, en-IN). Falls back to the raw value if unparseable.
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

// SAP Service Layer wants Edm.DateTimeOffset-style "yyyy-MM-dd" + "HH:mm".
function fmt(when) {
  const d = when instanceof Date ? when : new Date(when);
  const date = d.toISOString().slice(0, 10);
  const time = d.toTimeString().slice(0, 5);
  return { date, time };
}

/**
 * Push one call attempt to SAP as a Conversation Activity linked to the
 * opportunity stage — LIVE (the caller awaits this).
 * Resolves (never rejects) with a status the caller can return to the UI:
 *   { synced: true,  activityCode }                    — created in SAP
 *   { synced: false, skipped: true }                   — disabled / missing ids
 *   { synced: false, error: '<message>' }              — SAP rejected it (row marked 'failed')
 *
 * @param {object}  args
 * @param {object}  args.db            — telecaller MySQL pool (req.db.telecaller)
 * @param {number}  args.attemptId     — lead_attempts.id just inserted
 * @param {number}  args.oppId         — SAP Opportunity DocEntry
 * @param {string}  args.cardCode      — SAP BP CardCode (lead_extensions.customer_card_code)
 * @param {number}  args.attemptNumber — call sequence number
 * @param {string}  args.outcome       — lead_attempts outcome enum
 * @param {string} [args.notes]
 * @param {string} [args.attemptedBy]  — telecaller username
 * @param {Date|string} [args.attemptedAt]
 * @param {boolean} [args.readyNow]              — engaged sub-decision (physical meeting vs nurture)
 * @param {string}  [args.notInterestedReason]  — genuine_no | timing_budget | already_purchased
 * @param {Date|string} [args.callbackAt]        — callback time (call_back_requested)
 * @param {string}  [args.route]                — resolved route (when routing is armed)
 */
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
    // GET the opportunity once: pick the current stage line (to LINK the activity
    // onto) and its SalesPerson (for HandledBy). Non-fatal if it fails — we still
    // create the activity against the BP, just without the stage link.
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
      // CurrentStageNo points at the active stage's LineNum; fall back to the last line.
      const current =
        lines.find((l) => l.LineNum === opp.CurrentStageNo) || lines[lines.length - 1];
      stageLineNum = current?.LineNum;
      handledBy = current?.SalesPerson;
    } catch (err) {
      console.warn(`[sap-activity] opp ${oppId} line fetch failed:`, sapErr(err));
    }

    const { date, time } = fmt(attemptedAt);
    // The opportunity-stage link lives on the ACTIVITY side: the stage line (OPR1)
    // has NO activity column (verified live — its fields are LineNum/StageKey/…), so
    // the Activity entity's SalesOpportunityId + SalesOpportunityLine are what pin the
    // call onto the opportunity's current stage (the "Activities" arrow on the Stages
    // tab). We send them on the POST and read back the created activity.
    // Spell out the disposition: the outcome AND the sub-outcome the rep chose (e.g.
    // "Engaged: Yes, schedule physical meeting"). The full line goes into the activity's
    // CONTENT (Notes) + Details; Subject stays short (B1 caps it).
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
      Closed: 'tYES', // the call already happened
      SalesOpportunityId: oppId,
      ...(stageLineNum != null ? { SalesOpportunityLine: stageLineNum } : {}),
      ...(handledBy ? { HandledBy: handledBy } : {}),
    };

    // Resilient create — if SAP rejects a specific property ("Property 'X' … is
    // invalid") or a bad HandledBy / ActivityType, strip exactly that field and
    // retry, so a single unsupported field on this instance can never lose the whole
    // activity. Mirrors chesa_api_gateway's proven PostActivity self-healing.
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
        // Generic: SAP names the offending property — drop just that one and retry.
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
        if (!fixed) break; // unknown error — stop retrying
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
