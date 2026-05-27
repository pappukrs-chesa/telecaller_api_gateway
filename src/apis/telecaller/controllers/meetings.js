// Zoom + Physical meeting endpoints (Track1 §4.2, §5.4, §8 Day 3 / Day 5).
//
//   POST /api/telecaller/leads/:id/zoom-meeting        — insert meeting_records (zoom)
//   POST /api/telecaller/leads/:id/physical-meeting/schedule  — FIRES handoff to sales
//
// The physical-meeting endpoint is gated by qualificationGate (full
// qualification must be complete) — wired in routes/index.js.

import { PROOFS_PUBLIC_PREFIX } from '../../../config/upload.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';

export const scheduleZoomMeeting = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  const {
    meeting_at, layout_shared, design_fee_discussed,
    design_fee_paid, design_fee_declined, notes,
  } = req.body || {};

  if (!meeting_at) {
    return res.status(422).json({ success: false, message: 'meeting_at is required' });
  }

  const proofUrl = req.file ? `${PROOFS_PUBLIC_PREFIX}/${req.file.filename}` : null;

  if (truthy(design_fee_paid) && !proofUrl) {
    return res.status(422).json({
      success: false,
      message: 'paymentProof file is required when design_fee_paid is true',
    });
  }

  try {
    const result = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO meeting_records
         (opportunity_doc_entry, meeting_type, meeting_at,
          layout_shared, design_fee_discussed, design_fee_paid, design_fee_declined,
          payment_proof_url, scheduled_by, notes)
       VALUES (?, 'zoom', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        oppId,
        new Date(meeting_at),
        truthy(layout_shared),
        truthy(design_fee_discussed),
        truthy(design_fee_paid),
        truthy(design_fee_declined),
        proofUrl,
        req.user?.username || 'unknown',
        notes || null,
      ],
    );

    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET stage = 'zoom_meeting_done'
       WHERE opportunity_doc_entry = ? AND stage IN ('new','rapid_qualified','full_qualified')`,
      [oppId],
    );

    res.status(201).json({
      success: true,
      message: 'Zoom meeting logged',
      data: { meetingId: result.insertId, paymentProofUrl: proofUrl },
    });
  } catch (err) {
    console.error('scheduleZoomMeeting error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// Round-robin salesperson picker — Track1 §8 Day 5 fallback strategy.
// Real territory logic lands in Week 2; for now pick whoever has the
// fewest active assignments.
const pickSalesperson = async (db) => {
  const rows = await promiseQuery(
    db,
    `SELECT assigned_to, COUNT(*) AS load
       FROM lead_extensions
      WHERE stage NOT IN ('won','lost','dormant','archived')
        AND assigned_to LIKE 'sales:%'
   GROUP BY assigned_to
   ORDER BY load ASC
      LIMIT 1`,
  );
  return rows[0]?.assigned_to || 'sales:unassigned';
};

export const schedulePhysicalMeeting = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  const { meetingAt, location } = req.body || {};
  if (!meetingAt || !location) {
    return res.status(422).json({ success: false, message: 'meetingAt and location are required' });
  }

  try {
    const salesperson = await pickSalesperson(req.db.telecaller);

    const result = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO meeting_records
         (opportunity_doc_entry, meeting_type, meeting_at, location,
          scheduled_by, assigned_salesperson, sla_timer_starts_at)
       VALUES (?, 'physical', ?, ?, ?, ?, NOW())`,
      [oppId, new Date(meetingAt), location, req.user?.username || 'unknown', salesperson],
    );

    // Handoff event — flips ownership and stage in lead_extensions.
    // Track 2's manager-notify queue (when wired) will pick this up by
    // polling lead_extensions.handed_off_at IS NOT NULL.
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET
         handoff_from = assigned_to,
         assigned_to = ?,
         stage = 'physical_meeting_scheduled',
         handed_off_at = NOW()
       WHERE opportunity_doc_entry = ?`,
      [salesperson, oppId],
    );

    res.status(201).json({
      success: true,
      message: 'Physical meeting scheduled — handoff fired',
      data: {
        meetingId: result.insertId,
        assignedSalesperson: salesperson,
        event: 'lead.handoff_to_sales',
      },
    });
  } catch (err) {
    console.error('schedulePhysicalMeeting error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
