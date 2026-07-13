import { pushStageToSap, pushCloseDateToSap } from '../../../utils/sapStageSync.js';
import { withTransaction } from '../../../utils/withTransaction.js';
import { writePredictedClose } from '../../../utils/predictedClose.js';
import { DRIP_CONTENT } from './dripContent.js';
import { clearQualification } from './qualification.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const TRACK_CADENCE_DAYS = {
  '1_month':       [0, 1, 2, 3, 6, 9, 12, 15, 17],
  '3_month':       [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90],
  '6_plus_month':  [0, 14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168],

  '24_month':      [0, 10, 28, 60, 105, 160, 220, 285, 320, 390, 470, 545, 600, 645, 685, 715],
};

export const projectClosure = (track, startedAt, currentIndex = 0, nextMessageAt = null) => {
  const cadence = TRACK_CADENCE_DAYS[track];
  if (!cadence) return null;
  const total = cadence.length;
  const idx = Math.min(Math.max(Number(currentIndex) || 0, 0), total);
  const lastOffset = cadence[total - 1];
  const DAY = 86_400_000;

  const anchor = nextMessageAt ? new Date(nextMessageAt)
    : startedAt ? new Date(startedAt) : new Date();
  const projected = idx >= total
    ? anchor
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

const sapDate = (iso) => (iso ? String(iso).slice(0, 10) : null);

export const TIMELINE_TO_TRACK = {
  '1_month':       '1_month',
  '3_months':      '3_month',
  '6_plus_months': '6_plus_month',

  '3_month':       '3_month',
  '6_plus_month':  '6_plus_month',
};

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

export const enterDripForLead = async (tx, oppId, track, originOutcome = null) => {
  if (!track || !TRACK_CADENCE_DAYS[track]) {
    const err = new Error(`Invalid drip track "${track}" for lead ${oppId}`);
    err.code = 'INVALID_TRACK';
    throw err;
  }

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

  await tx.query(
    `UPDATE lead_extensions
        SET first_call_route = 'drip_info', dormant_since = NULL, reactivate_by = NULL
      WHERE opportunity_doc_entry = ?`,
    [oppId],
  );

  const projection = projectClosure(track, new Date(), 0, new Date());
  if (projection) {
    const ymd = sapDate(projection.projectedCompletionAt);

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

    const { projection } = await withTransaction(
      req.db.telecaller,
      (tx) => enterDripForLead(tx, oppId, track, null),
    );

    pushStageToSap(oppId, 'six_month_funnel');

    res.status(201).json({
      success: true,
      message: 'Lead entered drip track',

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

    let sapSynced = true;
    if (status === 'exited_manual') {
      const run = (sql, params) => promiseQuery(req.db.telecaller, sql, params);
      await clearQualification(run, oppId);
      await run(`UPDATE lead_extensions SET stage = 'unqualified' WHERE opportunity_doc_entry = ?`, [oppId]);
      sapSynced = await pushStageToSap(oppId, 'unqualified');
    } else {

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
