// Drip-sequence endpoints (Track1 §6, §8 Day 4).
//
//   POST /api/telecaller/drip/enter/:id  — start a drip track for a lead
//   POST /api/telecaller/drip/exit/:id   — manual exit (reason required)
//
// The actual message-sending loop is a cron job — see cron/dripEngine.js.
// That job reads drip_sequence_state rows where next_message_at <= now and
// status = 'active', calls the WhatsApp client, then advances the index.

import { pushStageToSap, pushCloseDateToSap } from '../../../utils/sapStageSync.js';
import { withTransaction } from '../../../utils/withTransaction.js';
import { writePredictedClose } from '../../../utils/predictedClose.js';
import { DRIP_CONTENT } from './dripContent.js';
import { clearQualification } from './qualification.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Per-track delay schedules (in days from entry). `current_message_index` is the
// index of the NEXT touch to send: 0 on entry (nothing sent yet) — the drip
// engine sends cadence[index] then advances to index+1. The array length doubles
// as the "track completed" sentinel (index === length ⇒ every touch has gone out).
export const TRACK_CADENCE_DAYS = {
  '1_month':       [0, 1, 2, 3, 6, 9, 12, 15, 17],
  '3_month':       [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90],
  '6_plus_month':  [0, 14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168],
  // 24-month "already purchased" long cycle — light retention over ~2 years for an
  // existing owner, tightening again into the replacement window. 16 touches / 715 days.
  '24_month':      [0, 10, 28, 60, 105, 160, 220, 285, 320, 390, 470, 545, 600, 645, 685, 715],
};

// Predicted-closure projection for a drip lead (Issue 4 — "show the projected
// closing date/stage, updated at every stage"). The track's last cadence offset is
// the natural completion horizon (1mo=17d / 3mo=90d / 6mo=168d from entry). To keep
// it accurate as the schedule slips, we anchor the remaining days on the NEXT
// scheduled touch (next_message_at) rather than the original start — so it
// re-projects each stage. `stageLabel` is the human label of the current touch from
// the per-touch content plan (DRIP_CONTENT). Returns null for an unknown track.
export const projectClosure = (track, startedAt, currentIndex = 0, nextMessageAt = null) => {
  const cadence = TRACK_CADENCE_DAYS[track];
  if (!cadence) return null;
  const total = cadence.length;
  const idx = Math.min(Math.max(Number(currentIndex) || 0, 0), total);
  const lastOffset = cadence[total - 1];
  const DAY = 86_400_000;
  // Anchor on the next scheduled send when active; fall back to start, then now.
  const anchor = nextMessageAt ? new Date(nextMessageAt)
    : startedAt ? new Date(startedAt) : new Date();
  const projected = idx >= total
    ? anchor                                                   // track complete
    : new Date(anchor.getTime() + (lastOffset - cadence[idx]) * DAY);
  const content = DRIP_CONTENT[track] || [];
  const stageLabel = idx >= total ? 'Track complete' : (content[idx]?.label || `Touch ${idx + 1}`);
  return {
    projectedCompletionAt: projected.toISOString(),
    stageIndex: idx,
    totalStages: total,
    stageLabel,
  };
};

// SAP date is 'YYYY-MM-DD'.
const sapDate = (iso) => (iso ? String(iso).slice(0, 10) : null);

// Maps a lead's timeline bucket (lead_extensions.timeline ENUM — note 3/6 are
// PLURAL: '1_month','3_months','6_plus_months') to a drip track
// (drip_sequence_state.track ENUM — SINGULAR: '1_month','3_month','6_plus_month').
// D0.4 — the plural bucket keys were missing, so '3_months'/'6_plus_months'
// resolved to undefined and enterDrip 422'd; only '1_month' ever worked. Both the
// plural column values and the singular track names are accepted, so a bucket
// from the DB or an explicit `track` from a caller both resolve.
export const TIMELINE_TO_TRACK = {
  '1_month':       '1_month',
  '3_months':      '3_month',
  '6_plus_months': '6_plus_month',
  // singular track names accepted too (explicit `track` / legacy callers)
  '3_month':       '3_month',
  '6_plus_month':  '6_plus_month',
};

// Derive the auto predicted-close for a lead from its CURRENT state — used when a call is
// logged so the predicted close is auto-SELECTED from the track rather than hand-typed.
// Prefers the live drip projection (most precise, re-projected as the schedule slips); falls
// back to the qualified-timeline bucket; returns null when there is nothing to project from
// (e.g. an unqualified lead not yet in a drip). `run(sql, params) -> rows`.
export const deriveAutoClose = async (run, oppId) => {
  const drip = await run(
    `SELECT track, current_message_index, started_at, next_message_at
       FROM drip_sequence_state WHERE opportunity_doc_entry = ? AND status = 'active' LIMIT 1`,
    [oppId],
  );
  if (drip && drip[0]) {
    const d = drip[0];
    const p = projectClosure(d.track, d.started_at, d.current_message_index, d.next_message_at);
    if (p) return sapDate(p.projectedCompletionAt);
  }
  const ext = await run(
    `SELECT timeline FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
    [oppId],
  );
  const track = ext && ext[0] ? TIMELINE_TO_TRACK[ext[0].timeline] : null;
  if (track) {
    const p = projectClosure(track, new Date(), 0, new Date());
    if (p) return sapDate(p.projectedCompletionAt);
  }
  return null;
};

// Internal, transaction-aware drip entry used by BOTH the HTTP enterDrip handler
// and the outcome dispatcher (routeOutcome). The HTTP qualificationGate does not
// protect internal callers, so this re-asserts the track is valid before the
// upsert. `originOutcome` records WHY the lead entered (engaged_not_ready /
// callback_exhausted / requalification) for per-entry content + audit (P1.1).
// Re-entry on the same lead resets the index (P3.5 will add a history snapshot).
// `tx` is a withTransaction handle (`tx.query(sql, params) -> rows`).
export const enterDripForLead = async (tx, oppId, track, originOutcome = null) => {
  if (!track || !TRACK_CADENCE_DAYS[track]) {
    const err = new Error(`Invalid drip track "${track}" for lead ${oppId}`);
    err.code = 'INVALID_TRACK';
    throw err;
  }
  // P3.5 — snapshot any existing drip into history before the upsert resets it,
  // so re-entry (re-qual, callback-exhaustion) keeps an audit trail. INSERT…SELECT
  // is a no-op when the lead has no prior drip row.
  await tx.query(
    `INSERT INTO drip_sequence_history
       (opportunity_doc_entry, track, origin_outcome, current_message_index, status, started_at, ended_at, exit_reason)
     SELECT opportunity_doc_entry, track, origin_outcome, current_message_index, status, started_at, exited_at, exit_reason
       FROM drip_sequence_state WHERE opportunity_doc_entry = ?`,
    [oppId],
  );
  await tx.query(
    `INSERT INTO drip_sequence_state
       (opportunity_doc_entry, track, origin_outcome, current_message_index, next_message_at, status, send_attempts)
     VALUES (?, ?, ?, 0, NOW(), 'active', 0)
     ON DUPLICATE KEY UPDATE
       track = VALUES(track),
       origin_outcome = VALUES(origin_outcome),
       current_message_index = 0,
       next_message_at = NOW(),
       status = 'active',
       exited_at = NULL,
       exit_reason = NULL,
       send_attempts = 0`,
    [oppId, track, originOutcome],
  );
  // One state at a time: entering an ACTIVE drip means the lead is being nurtured, so
  // it must NOT also be dormant / parked for a future re-touch — that stale state would
  // hide it from Calls Due, Upcoming Calls and the drip surfacing. Clear it on entry.
  await tx.query(
    `UPDATE lead_extensions
        SET first_call_route = 'drip_info', dormant_since = NULL, reactivate_by = NULL
      WHERE opportunity_doc_entry = ?`,
    [oppId],
  );
  // Issue 4 — seed the SAP opportunity's CloseDate with the projected nurture
  // completion so the SAP sales view reflects the predicted close. Fire-and-forget,
  // gated by SAP_SYNC_CLOSE_DATE (no-op until enabled at go-live). Covers every
  // entry path (manual enterDrip + routeOutcome) since both call this helper.
  const projection = projectClosure(track, new Date(), 0, new Date());
  if (projection) {
    const ymd = sapDate(projection.projectedCompletionAt);
    // Auto-SET the predicted close from the track (source='auto_track'), precedence-guarded
    // so it never clobbers a manual or customer-confirmed date. MySQL is the source of truth;
    // the SAP push stays gated by SAP_SYNC_CLOSE_DATE (unchanged, off until go-live).
    await writePredictedClose((sql, p) => tx.query(sql, p), oppId, ymd, 'auto_track');
    pushCloseDateToSap(oppId, ymd);
  }
  return { track, originOutcome, projection };
};

export const enterDrip = async (req, res) => {
  const oppId = Number(req.params.id);
  const { timelineBucket, track: explicitTrack } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const track = explicitTrack || TIMELINE_TO_TRACK[timelineBucket];
  if (!track || !TRACK_CADENCE_DAYS[track]) {
    return res.status(422).json({
      success: false,
      message: 'A valid track or timelineBucket is required',
      validTracks: Object.keys(TRACK_CADENCE_DAYS),
    });
  }

  try {
    // Manual enter has no originating outcome. Atomic via withTransaction.
    const { projection } = await withTransaction(
      req.db.telecaller,
      (tx) => enterDripForLead(tx, oppId, track, null),
    );

    // Push drip state to SAP U_CrmStage AFTER commit (non-blocking; never inside
    // the transaction — it's a network call).
    pushStageToSap(oppId, 'six_month_funnel');

    res.status(201).json({
      success: true,
      message: 'Lead entered drip track',
      // `projection` powers the FE entry confirmation ("Projected nurture
      // completion: <date> · Stage 1 of N").
      data: { opportunityDocEntry: oppId, track, projection },
    });
  } catch (err) {
    console.error('enterDrip error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const exitDrip = async (req, res) => {
  const oppId = Number(req.params.id);
  const { reason, status = 'exited_manual' } = req.body || {};

  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  if (!reason) {
    return res.status(422).json({ success: false, message: 'reason is required for manual exit' });
  }

  try {
    const result = await promiseQuery(
      req.db.telecaller,
      `UPDATE drip_sequence_state
         SET status = ?, exited_at = NOW(), exit_reason = ?
       WHERE opportunity_doc_entry = ? AND status = 'active'`,
      [status, reason, oppId],
    );
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'No active drip found for lead' });
    }

    // Amendment 2 (Theme 3): a MANUAL exit resets the lead to UNQUALIFIED so it shows
    // as such in the pipeline — and clears the captured qualification ("never carry
    // stale data forward"), so re-entry re-captures fresh. Only manual exits do this;
    // engine-driven exits (replied/opted-out/completed) keep their terminal stage.
    let sapSynced = true;
    if (status === 'exited_manual') {
      const run = (sql, params) => promiseQuery(req.db.telecaller, sql, params);
      await clearQualification(run, oppId); // NULLs qual fields, first_call_route='pending'
      await run(`UPDATE lead_extensions SET stage = 'unqualified' WHERE opportunity_doc_entry = ?`, [oppId]);
      sapSynced = await pushStageToSap(oppId, 'unqualified'); // awaited write-through
    } else {
      // Non-manual exit — re-sync the current stage to SAP so U_CrmStage isn't stuck on
      // six_month_funnel (fire-and-forget; the stage column is unchanged).
      promiseQuery(req.db.telecaller, 'SELECT stage FROM lead_extensions WHERE opportunity_doc_entry = ?', [oppId])
        .then(([row]) => { if (row) pushStageToSap(oppId, row.stage); })
        .catch(() => {});
    }

    res.json({ success: true, message: 'Drip exited', data: { opportunityDocEntry: oppId, status, reason, ...(status === 'exited_manual' ? { stage: 'unqualified', sapSynced } : {}) } });
  } catch (err) {
    console.error('exitDrip error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
