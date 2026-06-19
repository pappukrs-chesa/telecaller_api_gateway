// Drip-sequence endpoints (Track1 §6, §8 Day 4).
//
//   POST /api/telecaller/drip/enter/:id  — start a drip track for a lead
//   POST /api/telecaller/drip/exit/:id   — manual exit (reason required)
//
// The actual message-sending loop is a cron job — see cron/dripEngine.js.
// That job reads drip_sequence_state rows where next_message_at <= now and
// status = 'active', calls the WhatsApp client, then advances the index.

import { pushStageToSap } from '../../../utils/sapStageSync.js';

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
};

// Maps a lead's timeline bucket (lead_extensions.timeline ENUM — note 3/6 are
// PLURAL: '1_month','3_months','6_plus_months') to a drip track
// (drip_sequence_state.track ENUM — SINGULAR: '1_month','3_month','6_plus_month').
// D0.4 — the plural bucket keys were missing, so '3_months'/'6_plus_months'
// resolved to undefined and enterDrip 422'd; only '1_month' ever worked. Both the
// plural column values and the singular track names are accepted, so a bucket
// from the DB or an explicit `track` from a caller both resolve.
const TIMELINE_TO_TRACK = {
  '1_month':       '1_month',
  '3_months':      '3_month',
  '6_plus_months': '6_plus_month',
  // singular track names accepted too (explicit `track` / legacy callers)
  '3_month':       '3_month',
  '6_plus_month':  '6_plus_month',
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
    // Upsert — re-entry on the same lead resets the index.
    await promiseQuery(
      req.db.telecaller,
      `INSERT INTO drip_sequence_state
         (opportunity_doc_entry, track, current_message_index, next_message_at, status)
       VALUES (?, ?, 0, NOW(), 'active')
       ON DUPLICATE KEY UPDATE
         track = VALUES(track),
         current_message_index = 0,
         next_message_at = NOW(),
         status = 'active',
         exited_at = NULL,
         exit_reason = NULL`,
      [oppId, track],
    );

    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET first_call_route = 'drip_info' WHERE opportunity_doc_entry = ?`,
      [oppId],
    );

    // Push drip state to SAP U_CrmStage (non-blocking; no StageKey change — stage column unchanged)
    pushStageToSap(oppId, 'six_month_funnel');

    res.status(201).json({
      success: true,
      message: 'Lead entered drip track',
      data: { opportunityDocEntry: oppId, track },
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

    // Push current stage back to SAP — drip exit doesn't change the stage column,
    // but we re-sync to SAP so U_CrmStage is no longer showing six_month_funnel.
    promiseQuery(req.db.telecaller, 'SELECT stage FROM lead_extensions WHERE opportunity_doc_entry = ?', [oppId])
      .then(([row]) => { if (row) pushStageToSap(oppId, row.stage); })
      .catch(() => {});

    res.json({ success: true, message: 'Drip exited', data: { opportunityDocEntry: oppId, status, reason } });
  } catch (err) {
    console.error('exitDrip error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
