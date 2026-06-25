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
// Stage linking is NATIVE here: the Activity entity exposes SalesOpportunityId +
// SalesOpportunityLine, so we pin the call straight onto the opportunity's current
// stage row in the POST — no fragile SalesOpportunitiesLines PATCH. We GET the
// opportunity once to read the current stage line (CurrentStageNo) and its
// SalesPerson (for HandledBy, since the owner code isn't persisted in MySQL).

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
    // GET the opportunity once: pick the current stage line (to pin the activity
    // onto) and its SalesPerson (for HandledBy). Non-fatal if it fails — we still
    // create the activity linked to the opportunity, just without a stage line.
    let stageLine;
    let handledBy;
    try {
      const oppRes = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'get',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
      });
      const opp = oppRes.data || {};
      const lines = opp.SalesOpportunitiesLines || [];
      // CurrentStageNo points at the active stage's LineNum; fall back to the last line.
      const current =
        lines.find((l) => l.LineNum === opp.CurrentStageNo) || lines[lines.length - 1];
      stageLine = current?.LineNum;
      handledBy = current?.SalesPerson;
    } catch (err) {
      console.warn(`[sap-activity] opp ${oppId} line fetch failed:`, sapErr(err));
    }

    const { date, time } = fmt(attemptedAt);
    const payload = {
      CardCode: cardCode,
      Activity: ACTIVITY_ENUM,
      ...(ACTIVITY_TYPE !== undefined ? { ActivityType: ACTIVITY_TYPE } : {}),
      Details: `Call #${attemptNumber} - ${OUTCOME_LABEL[outcome] || outcome}`.slice(0, 50),
      Notes: [notes, `Logged by ${attemptedBy || 'unknown'} via Ashva CRM`]
        .filter(Boolean)
        .join('\n'),
      ActivityDate: date,
      ActivityTime: time,
      Closed: 'tYES', // the call already happened
      // Native opportunity-stage link (Activity entity fields).
      SalesOpportunityId: oppId,
      ...(stageLine != null ? { SalesOpportunityLine: stageLine } : {}),
      ...(handledBy ? { HandledBy: handledBy } : {}),
    };

    const created = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'post',
      url: `${BASE_URL}/Activities`,
      data: payload,
    });
    const activityCode = created.data?.ActivityCode ?? null;

    if (db && attemptId) {
      await promiseQuery(
        db,
        `UPDATE lead_attempts
            SET sap_activity_code=?, sap_sync_status='synced', sap_synced_at=NOW()
          WHERE id=?`,
        [activityCode, attemptId],
      );
    }
    return { synced: true, activityCode };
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
