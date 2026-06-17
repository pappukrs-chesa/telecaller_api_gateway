// SAP Call-Activity Sync — logs each telecaller call attempt into SAP as a
// Conversation Activity (OCLG) on the lead's SalesOpportunity. (This B1 version's
// BoActivities enum has no 'cn_PhoneCall', so a call = cn_Conversation; the call
// outcome is carried in the activity's Details/Notes.)
//
// Mirrors the fire-and-forget posture of sapStageSync.js: a SAP failure logs a
// warning and flips the row to sap_sync_status='failed', but NEVER throws — the
// MySQL lead_attempts row is already committed and the rep's flow is untouched.
//
// Gating (kept off until verified on live Ashva — same caution as SAP_SYNC_UDFS):
//   SAP_PUSH_CALL_ACTIVITIES=true   — master switch. Off ⇒ no-op.
//   SAP_CALL_ACTIVITY_TYPE=<int>    — OCLT subject code for the activity
//                                     (discover via GET {BASE_URL}/ActivityTypes).
//   SAP_STAGE_ACTIVITY_FIELD=<name> — SalesOpportunitiesLine property that links a
//                                     stage row to an activity (DB OPR1.AtcEntry).
//                                     Discover via $metadata. UNSET ⇒ BP/CardCode-
//                                     level activity only (safe default).
//
// NOTE on stage linking: SAP Service-Layer PATCH of a document's line collection
// replaces it, so we round-trip the FULL SalesOpportunitiesLines array and only
// mutate the target line's activity field. A stage row links ONE activity, so this
// pins the *latest* call to the current stage; every call remains queryable as an
// activity under the opportunity's CardCode. Validate on a throwaway opp first.

import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;
const ENABLED = process.env.SAP_PUSH_CALL_ACTIVITIES === 'true';
const ACTIVITY_TYPE = process.env.SAP_CALL_ACTIVITY_TYPE
  ? Number(process.env.SAP_CALL_ACTIVITY_TYPE)
  : undefined;
const STAGE_ACTIVITY_FIELD = process.env.SAP_STAGE_ACTIVITY_FIELD || '';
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
 * Push one call attempt to SAP as a Phone Call Activity — fire-and-forget.
 * Resolves (never rejects); on failure it marks the row 'failed' for retry.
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
  if (!ENABLED || !BASE_URL || !oppId || !cardCode) return;

  const markFailed = () => {
    if (db && attemptId) {
      promiseQuery(db, `UPDATE lead_attempts SET sap_sync_status='failed' WHERE id=?`, [attemptId])
        .catch(() => {});
    }
  };

  try {
    // One GET serves two needs: the stage line to link, and its SalesPerson for
    // HandledBy (the owner code isn't persisted in MySQL). Non-fatal if it fails.
    let lines = [];
    let stageIdx = -1;
    let handledBy;
    try {
      const oppRes = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'get',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
      });
      lines = oppRes.data?.SalesOpportunitiesLines || [];
      stageIdx = lines.length - 1; // current/latest stage row
      handledBy = lines[stageIdx]?.SalesPerson;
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
      ...(handledBy ? { HandledBy: handledBy } : {}),
    };

    const created = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'post',
      url: `${BASE_URL}/Activities`,
      data: payload,
    });
    const activityCode = created.data?.ActivityCode ?? null;

    // Optional: pin the activity onto the current stage line. Opt-in via
    // SAP_STAGE_ACTIVITY_FIELD because the property name is patch-specific and a
    // bad PATCH can disturb the line collection. Round-trips the full array.
    if (activityCode && STAGE_ACTIVITY_FIELD && stageIdx >= 0) {
      const nextLines = lines.map((l, i) => ({
        LineNum: l.LineNum,
        ...(i === stageIdx ? { [STAGE_ACTIVITY_FIELD]: activityCode } : {}),
      }));
      await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'patch',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
        data: { SalesOpportunitiesLines: nextLines },
      }).catch((err) =>
        console.warn(`[sap-activity] stage-link failed opp ${oppId}:`, sapErr(err)),
      );
    }

    if (db && attemptId) {
      await promiseQuery(
        db,
        `UPDATE lead_attempts
            SET sap_activity_code=?, sap_sync_status='synced', sap_synced_at=NOW()
          WHERE id=?`,
        [activityCode, attemptId],
      );
    }
  } catch (err) {
    console.warn(
      `[sap-activity] push failed for opp ${oppId} (attempt #${attemptNumber}):`,
      sapErr(err),
    );
    markFailed();
  }
}
