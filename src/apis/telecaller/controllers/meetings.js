// Zoom + Physical meeting endpoints (Track1 §4.2, §5.4, §8 Day 3 / Day 5).
//
//   POST /api/telecaller/leads/:id/zoom-meeting        — insert meeting_records (zoom)
//   POST /api/telecaller/leads/:id/physical-meeting/schedule  — FIRES handoff to sales
//
// The physical-meeting endpoint is gated by qualificationGate (full
// qualification must be complete) — wired in routes/index.js.

import { PROOFS_PUBLIC_PREFIX } from '../../../config/upload.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';
import { sendMeetingEmail } from '../../../utils/meetingEmail.js';
import { sendMeetingWhatsApp } from '../../../utils/meetingWhatsapp.js';
import { getBpFromSap } from '../../../utils/sapBpCache.js';
import { createZoomMeeting, updateZoomMeeting } from '../../../utils/zoomClient.js';
import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { performHandover } from '../../../utils/salesHandover.js';
import { createDesignerFeeLink, DESIGNER_FEE_AMOUNT } from '../../../services/paymentLink.js';

// SAP Service Layer base (best-effort BP address patch on physical-meeting booking).
// Without this declaration the physical-meeting handler threw "BASE_URL is not defined".
const BASE_URL = process.env.BASE_URL;

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';

// Load the lead's contact (MySQL-first, SAP fallback) + telecaller email, then send the
// meeting EMAIL + WHATSAPP for an EXISTING zoom meeting row. Shared by resend + reschedule
// so the invite stays identical to the original booking. Both sends are non-blocking; the
// WhatsApp result is returned so the caller can report it.
async function notifyZoomMeeting(db, { meeting, username }) {
  const oppId = meeting.opportunity_doc_entry;
  const [leadRow] = await promiseQuery(
    db,
    `SELECT le.customer_card_code, le.customer_name, le.equipment_interest, le.budget_range, le.stage,
            le.email AS lead_email, le.phone AS lead_phone, le.whatsapp_number AS lead_whatsapp,
            l.email AS telecaller_email
       FROM lead_extensions le
       LEFT JOIN login l ON l.username = ?
      WHERE le.opportunity_doc_entry = ? LIMIT 1`,
    [username || '', oppId],
  ).catch(() => [null]);
  if (!leadRow) return { emailed: false, meetingWhatsApp: null };

  const bp = await getBpFromSap(leadRow.customer_card_code).catch(() => null);

  sendMeetingEmail({
    meetingType: 'zoom',
    meetingAt: meeting.meeting_at,
    customerName: leadRow.customer_name || bp?.cardName,
    customerEmail: leadRow.lead_email || bp?.email,
    telecallerName: username,
    telecallerEmail: leadRow.telecaller_email,
    equipment: leadRow.equipment_interest,
    budgetRange: leadRow.budget_range,
    notes: meeting.notes || null,
    stage: leadRow.stage || null,
    zoomJoinUrl: meeting.zoom_join_url,
  }).catch(() => {});

  const meetingWhatsApp = await sendMeetingWhatsApp({
    db,
    oppId,
    phone: leadRow.lead_whatsapp || leadRow.lead_phone || bp?.phone,
    customerName: leadRow.customer_name || bp?.cardName,
    meetingAt: meeting.meeting_at,
    joinUrl: meeting.zoom_join_url,
    meetingType: 'zoom',
  }).catch((e) => ({ ok: false, error: e.message }));

  return { emailed: true, meetingWhatsApp };
}

export const scheduleZoomMeeting = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  const {
    meeting_at, layout_shared, design_fee_discussed,
    design_fee_paid, design_fee_declined, notes,
    extra_emails, duration_minutes,
  } = req.body || {};

  if (!meeting_at) {
    return res.status(422).json({ success: false, message: 'meeting_at is required' });
  }
  // Reject a non-empty but unparseable date here → clean 422 (otherwise
  // new Date('notadate') becomes Invalid Date and MySQL 500s on a NOT NULL col).
  if (Number.isNaN(new Date(meeting_at).getTime())) {
    return res.status(422).json({ success: false, message: 'meeting_at is not a valid date/time' });
  }

  const proofUrl = req.file ? `${PROOFS_PUBLIC_PREFIX}/${req.file.filename}` : null;

  if (truthy(design_fee_paid) && !proofUrl) {
    return res.status(422).json({
      success: false,
      message: 'paymentProof file is required when design_fee_paid is true',
    });
  }

  // SOP §4A: "If declined, only telecaller may move to timeline funnel."
  // When design_fee_declined=true, only a telecaller is allowed to log this
  // meeting (because logging it with declined triggers the timeline move).
  if (truthy(design_fee_declined) && req.user?.role !== 'telecaller') {
    return res.status(403).json({
      success: false,
      error: 'only_telecaller_can_move_declined',
      message: 'Only a telecaller may move declined-fee leads to the timeline funnel',
    });
  }

  try {
    // Create a real Zoom meeting and capture its join link (non-blocking — if
    // Zoom is unavailable/unconfigured the booking still succeeds, just without
    // a generated link).
    let zoom = null;
    try {
      zoom = await createZoomMeeting({
        topic: `Chesa Dental — Zoom Consultation (Lead #${oppId})`,
        startTime: meeting_at,
        durationMinutes: duration_minutes,
      });
    } catch (zErr) {
      console.warn('[zoom] meeting create failed (non-blocking):', zErr.response?.data?.message || zErr.message);
    }

    const result = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO meeting_records
         (opportunity_doc_entry, meeting_type, meeting_at,
          layout_shared, design_fee_discussed, design_fee_paid, design_fee_declined,
          payment_proof_url, scheduled_by, notes,
          zoom_meeting_id, zoom_join_url, zoom_start_url, zoom_passcode, duration_minutes)
       VALUES (?, 'zoom', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        zoom?.id || null,
        zoom?.joinUrl || null,
        zoom?.startUrl || null,
        zoom?.passcode || null,
        Number(duration_minutes) || null,
      ],
    );

    // Determine next stage based on design fee outcome (SOP §4A):
    // - fee paid + proof uploaded → sales_handover
    // - fee declined (telecaller only) → timeline funnel (six_month_funnel)
    // - neither → zoom_meeting_done (awaiting fee decision)
    let nextStage = 'zoom_meeting_done';
    if (truthy(design_fee_paid) && proofUrl) {
      nextStage = 'sales_handover';
    } else if (truthy(design_fee_declined)) {
      nextStage = 'six_month_funnel';
    }

    const stageUpd = await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET stage = ?
       WHERE opportunity_doc_entry = ? AND stage IN ('new','rapid_qualified','full_qualified','zoom_meeting_done')`,
      [nextStage, oppId],
    );
    // Only report/sync the transition if the guarded UPDATE actually moved the
    // row — otherwise (lead already past the zoom stage) we'd tell the client
    // and SAP about a transition that did not happen (SAP/DB divergence).
    const stageChanged = stageUpd.affectedRows > 0;
    if (stageChanged) {
      pushStageToSap(oppId, nextStage);
    }

    // Booking a Zoom meeting *is* deciding the online-meeting route — record it so
    // the "Route Decided" checklist completes and the lead's first_call_route is set.
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET first_call_route = 'online_meeting'
       WHERE opportunity_doc_entry = ? AND (first_call_route IS NULL OR first_call_route = 'pending')`,
      [oppId],
    ).catch(() => {});

    // Notify the doctor (email + WhatsApp) with the meeting details — non-blocking.
    // Contact comes MySQL-first (persisted at intake) so it works even when the
    // live SAP BP lookup is slow/down; SAP is only a fallback.
    let meetingWhatsApp = null;
    const [leadRow] = await promiseQuery(
      req.db.telecaller,
      `SELECT le.customer_card_code, le.customer_name, le.equipment_interest, le.budget_range, le.stage,
              le.email AS lead_email, le.phone AS lead_phone, le.whatsapp_number AS lead_whatsapp,
              l.email AS telecaller_email
       FROM lead_extensions le
       LEFT JOIN login l ON l.username = ?
       WHERE le.opportunity_doc_entry = ? LIMIT 1`,
      [req.user?.username || '', oppId],
    ).catch(() => [null]);

    if (leadRow) {
      const bp = await getBpFromSap(leadRow.customer_card_code).catch(() => null);
      const extraEmailList = extra_emails
        ? extra_emails.split(',').map(e => e.trim()).filter(Boolean)
        : [];
      // Email to the doctor (uses the persisted lead email first).
      sendMeetingEmail({
        meetingType: 'zoom',
        meetingAt: meeting_at,
        customerName: leadRow.customer_name || bp?.cardName,
        customerEmail: leadRow.lead_email || bp?.email,
        telecallerName: req.user?.username,
        telecallerEmail: leadRow.telecaller_email,
        extraEmails: extraEmailList,
        equipment: leadRow.equipment_interest,
        budgetRange: leadRow.budget_range,
        notes: notes || null,
        stage: nextStage,
        zoomJoinUrl: zoom?.joinUrl,
      }).catch(() => {});
      // WhatsApp template to the doctor with the Zoom join link — logged to the
      // Replies thread. Awaited + guarded so a WhatsApp failure never fails the booking.
      meetingWhatsApp = await sendMeetingWhatsApp({
        db: req.db.telecaller,
        oppId,
        phone: leadRow.lead_whatsapp || leadRow.lead_phone || bp?.phone,
        customerName: leadRow.customer_name || bp?.cardName,
        meetingAt: meeting_at,
        joinUrl: zoom?.joinUrl,
        meetingType: 'zoom',
      }).catch((e) => ({ ok: false, error: e.message }));
    }

    res.status(201).json({
      success: true,
      message: stageChanged
        ? `Zoom meeting logged — stage set to ${nextStage}`
        : 'Zoom meeting logged — stage unchanged (lead already past the zoom stage)',
      data: {
        meetingId: result.insertId,
        paymentProofUrl: proofUrl,
        stage: stageChanged ? nextStage : null,
        stageChanged,
        zoomCreated: Boolean(zoom),
        zoomJoinUrl: zoom?.joinUrl || null,
        zoomStartUrl: zoom?.startUrl || null, // host-only (do not show to customer)
        zoomPasscode: zoom?.passcode || null,
        meetingWhatsApp,
      },
    });
  } catch (err) {
    console.error('scheduleZoomMeeting error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/telecaller/meetings/:meetingId/summary — upload meeting summary.
// SOP §4B: must be uploaded within 6h of meeting_at.
export const uploadMeetingSummary = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }

  const summaryUrl = req.file ? `${PROOFS_PUBLIC_PREFIX}/${req.file.filename}` : null;
  if (!summaryUrl) {
    return res.status(422).json({ success: false, message: 'Meeting summary file is required' });
  }

  try {
    const meetings = await promiseQuery(
      req.db.telecaller,
      'SELECT id, meeting_at, meeting_summary_url, sla_summary_breached FROM meeting_records WHERE id = ? AND meeting_type = ?',
      [meetingId, 'physical'],
    );
    if (!meetings.length) {
      return res.status(404).json({ success: false, message: 'Physical meeting not found' });
    }
    const meeting = meetings[0];
    if (meeting.meeting_summary_url) {
      return res.status(409).json({ success: false, message: 'Summary already uploaded' });
    }

    const meetingTime = new Date(meeting.meeting_at);
    const now = new Date();
    const hoursElapsed = (now - meetingTime) / (1000 * 60 * 60);
    const withinSla = hoursElapsed <= 6;

    await promiseQuery(
      req.db.telecaller,
      'UPDATE meeting_records SET meeting_summary_url = ?, meeting_summary_uploaded_at = NOW() WHERE id = ?',
      [summaryUrl, meetingId],
    );

    res.json({
      success: true,
      message: withinSla ? 'Meeting summary uploaded within SLA' : 'Meeting summary uploaded (SLA already breached)',
      data: { meetingId, summaryUrl, withinSla, hoursElapsed: Math.round(hoursElapsed * 10) / 10 },
    });
  } catch (err) {
    console.error('uploadMeetingSummary error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/telecaller/meetings/:meetingId/sla — get SLA status for a meeting.
export const getMeetingSlaStatus = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }

  try {
    const meetings = await promiseQuery(
      req.db.telecaller,
      `SELECT id, opportunity_doc_entry, meeting_at, meeting_type,
              meeting_summary_url, meeting_summary_uploaded_at,
              quotation_id, decision_timeline_confirmed,
              sla_summary_breached, sla_quote_breached
       FROM meeting_records WHERE id = ?`,
      [meetingId],
    );
    if (!meetings.length) {
      return res.status(404).json({ success: false, message: 'Meeting not found' });
    }
    const m = meetings[0];
    const now = new Date();
    const meetingTime = new Date(m.meeting_at);
    const hoursElapsed = (now - meetingTime) / (1000 * 60 * 60);

    const summaryDeadline = new Date(meetingTime.getTime() + 6 * 60 * 60 * 1000);
    const quoteDeadline = new Date(meetingTime.getTime() + 12 * 60 * 60 * 1000);

    res.json({
      success: true,
      data: {
        meetingId: m.id,
        meetingType: m.meeting_type,
        meetingAt: m.meeting_at,
        hoursElapsed: Math.round(hoursElapsed * 10) / 10,
        summary: {
          uploaded: !!m.meeting_summary_url,
          url: m.meeting_summary_url,
          uploadedAt: m.meeting_summary_uploaded_at,
          deadline: summaryDeadline,
          // Computed live (deadline passed, nothing uploaded), falling back to
          // the flag set by the 2-min SLA job — so 'breached' is accurate now,
          // not only after the next job run.
          breached: (!m.meeting_summary_url && now > summaryDeadline) || !!m.sla_summary_breached,
          remainingMs: Math.max(0, summaryDeadline - now),
        },
        quotation: {
          created: !!m.quotation_id,
          quotationId: m.quotation_id,
          deadline: quoteDeadline,
          breached: (!m.quotation_id && now > quoteDeadline) || !!m.sla_quote_breached,
          remainingMs: Math.max(0, quoteDeadline - now),
        },
        decisionTimelineConfirmed: !!m.decision_timeline_confirmed,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/telecaller/meetings/:meetingId/confirm-timeline — post-meeting
// timeline confirmation. Required before further progression.
export const confirmDecisionTimeline = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }

  try {
    const result = await promiseQuery(
      req.db.telecaller,
      'UPDATE meeting_records SET decision_timeline_confirmed = TRUE WHERE id = ? AND meeting_type = ?',
      [meetingId, 'physical'],
    );
    if (!result.affectedRows) {
      return res.status(404).json({ success: false, message: 'Physical meeting not found' });
    }
    res.json({
      success: true,
      message: 'Decision timeline confirmed',
      data: { meetingId },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /leads/:id/physical-meeting/schedule
// Amendment 2 (Theme 7/9): the rep names the SALES EMPLOYEE on the same screen and
// reconfirms the address; booking fires the AUTOMATIC handover to that named employee
// (real SAP ownership write — no more round-robin synthetic owner). Gated by
// qualificationGate (full union bar) + address reconfirm.
export const schedulePhysicalMeeting = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  const { meetingAt, location, address, salesUsername, extraEmails } = req.body || {};
  if (!meetingAt || !location) {
    return res.status(422).json({ success: false, message: 'meetingAt and location are required' });
  }
  if (!salesUsername) {
    return res.status(422).json({ success: false, message: 'salesUsername is required — name the sales employee for this meeting' });
  }
  if (!address) {
    return res.status(422).json({ success: false, message: 'address is required — reconfirm the lead address before booking' });
  }
  if (Number.isNaN(new Date(meetingAt).getTime())) {
    return res.status(422).json({ success: false, message: 'meetingAt is not a valid date/time' });
  }

  try {
    // Reconfirm the address: persist it + stamp address_reconfirmed_at, and write it
    // through to the SAP BusinessPartner (best-effort).
    const [pre] = await promiseQuery(
      req.db.telecaller,
      'SELECT customer_card_code FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
      [oppId],
    );
    if (!pre) return res.status(404).json({ success: false, message: 'Lead not found' });

    await promiseQuery(
      req.db.telecaller,
      'UPDATE lead_extensions SET address = ?, address_reconfirmed_at = NOW() WHERE opportunity_doc_entry = ?',
      [address, oppId],
    );
    if (BASE_URL && pre.customer_card_code) {
      sapRequest({
        dbType: TELECALLER_SAP_DB, method: 'patch',
        url: `${BASE_URL}/BusinessPartners('${pre.customer_card_code}')`,
        data: { Address: address },
      }).catch((e) => console.warn('[physical-meeting] BP address patch failed:', e.response?.data?.error?.message?.value || e.message));
    }

    // Insert the meeting record with the REAL sales username.
    const result = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO meeting_records
         (opportunity_doc_entry, meeting_type, meeting_at, location,
          scheduled_by, assigned_salesperson, sla_timer_starts_at)
       VALUES (?, 'physical', ?, ?, ?, ?, NOW())`,
      [oppId, new Date(meetingAt), location, req.user?.username || 'unknown', salesUsername],
    );

    // AUTOMATIC handover to the named sales employee — real SAP ownership write
    // (awaited). Stage becomes physical_meeting_scheduled (owned by sales).
    const handover = await performHandover(req.db.telecaller, {
      oppId, salesUsername, fromUser: req.user?.username, stage: 'physical_meeting_scheduled',
    });
    if (!handover.ok) {
      return res.status(handover.status).json({ success: false, message: handover.message });
    }

    // first_call_route reflects the physical-meeting decision.
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions SET first_call_route = 'physical_meeting' WHERE opportunity_doc_entry = ?`,
      [oppId],
    ).catch(() => {});

    // P3.4 — booking a physical meeting exits any active drip so a converting lead
    // stops receiving nurture touches.
    await promiseQuery(
      req.db.telecaller,
      `UPDATE drip_sequence_state
          SET status = 'exited_meeting_booked', exited_at = NOW(), exit_reason = 'Physical meeting booked'
        WHERE opportunity_doc_entry = ? AND status = 'active'`,
      [oppId],
    );

    // Send meeting notification email + WhatsApp (both non-blocking)
    let meetingWhatsApp = null;
    const [leadRow] = await promiseQuery(
      req.db.telecaller,
      `SELECT le.customer_card_code, le.customer_name, le.equipment_interest, le.budget_range,
              le.phone AS lead_phone, le.whatsapp_number AS lead_whatsapp,
              l.email AS telecaller_email
       FROM lead_extensions le
       LEFT JOIN login l ON l.username = ?
       WHERE le.opportunity_doc_entry = ? LIMIT 1`,
      [req.user?.username || '', oppId],
    ).catch(() => [null]);

    if (leadRow) {
      const bp = await getBpFromSap(leadRow.customer_card_code).catch(() => null);
      const extraEmailList = Array.isArray(extraEmails)
        ? extraEmails.filter(Boolean)
        : (extraEmails ? String(extraEmails).split(',').map(e => e.trim()).filter(Boolean) : []);
      sendMeetingEmail({
        meetingType: 'physical',
        meetingAt: meetingAt,
        customerName: bp?.cardName || leadRow.customer_name,
        customerEmail: bp?.email,
        telecallerName: req.user?.username,
        telecallerEmail: leadRow.telecaller_email,
        extraEmails: extraEmailList,
        equipment: leadRow.equipment_interest,
        budgetRange: leadRow.budget_range,
        location,
        stage: 'physical_meeting_scheduled',
      }).catch(() => {});

      // WhatsApp template to the doctor with the venue + date/time — logged to the
      // Replies thread. Awaited + guarded so a WhatsApp failure never fails the booking.
      meetingWhatsApp = await sendMeetingWhatsApp({
        db: req.db.telecaller,
        oppId,
        phone: leadRow.lead_whatsapp || leadRow.lead_phone || bp?.phone,
        customerName: bp?.cardName || leadRow.customer_name,
        meetingAt,
        meetingType: 'physical',
        location,
        address,
      }).catch((e) => ({ ok: false, error: e.message }));
    }

    res.status(201).json({
      success: true,
      message: handover.sapSynced
        ? 'Physical meeting scheduled — handed to sales'
        : 'Physical meeting scheduled — SAP ownership assignment failed, retry later',
      data: {
        meetingId: result.insertId,
        assignedSalesperson: salesUsername,
        sapSynced: handover.sapSynced,
        event: 'lead.handoff_to_sales',
        meetingWhatsApp,
      },
    });
  } catch (err) {
    console.error('schedulePhysicalMeeting error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/telecaller/meetings/:meetingId/zoom-outcome
// Amendment 2 (Theme 8): during/after the Zoom the rep edits THAT call-log row with the
// outcome + notes (and, later, a design-fee payment link). This is an EDIT — it must NOT
// re-trigger the stage transition or re-send the meeting notifications. It only updates
// the meeting row's design-fee fields + outcome notes. The actual stage move stays with
// the original booking (scheduleZoomMeeting) and a future paid-link confirmation.
export const updateZoomOutcome = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }
  const { outcome_notes, design_fee_discussed, design_fee_paid, design_fee_declined } = req.body || {};

  try {
    const [meeting] = await promiseQuery(
      req.db.telecaller,
      `SELECT id FROM meeting_records WHERE id = ? AND meeting_type = 'zoom'`,
      [meetingId],
    );
    if (!meeting) return res.status(404).json({ success: false, message: 'Zoom meeting not found' });

    const sets = ['outcome_recorded_at = NOW()'];
    const params = [];
    if (outcome_notes !== undefined) { sets.push('outcome_notes = ?'); params.push(outcome_notes || null); }
    if (design_fee_discussed !== undefined) { sets.push('design_fee_discussed = ?'); params.push(truthy(design_fee_discussed)); }
    if (design_fee_paid !== undefined) { sets.push('design_fee_paid = ?'); params.push(truthy(design_fee_paid)); }
    if (design_fee_declined !== undefined) { sets.push('design_fee_declined = ?'); params.push(truthy(design_fee_declined)); }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE meeting_records SET ${sets.join(', ')} WHERE id = ?`,
      [...params, meetingId],
    );

    res.json({ success: true, message: 'Zoom outcome updated', data: { meetingId } });
  } catch (err) {
    console.error('updateZoomOutcome error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/telecaller/meetings/:meetingId/design-fee-link
// Amendment 2 (Theme 8) — "send the ₹5,000 designer-fee payment link." Goes through the
// pluggable payment SEAM (services/paymentLink.js). No real provider is wired (decision
// #5): the stub returns a placeholder + `enabled:false`, and we record the attempt on
// the meeting row (status 'link_sent', ref/url) so the flow exists end-to-end and a
// provider can be dropped in later without touching this endpoint.
export const sendDesignerFeeLink = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }
  try {
    const [meeting] = await promiseQuery(
      req.db.telecaller,
      `SELECT id, opportunity_doc_entry FROM meeting_records WHERE id = ? AND meeting_type = 'zoom'`,
      [meetingId],
    );
    if (!meeting) return res.status(404).json({ success: false, message: 'Zoom meeting not found' });

    const link = await createDesignerFeeLink(meeting.opportunity_doc_entry, { amount: DESIGNER_FEE_AMOUNT });

    await promiseQuery(
      req.db.telecaller,
      `UPDATE meeting_records
          SET design_fee_payment_status = 'link_sent',
              design_fee_payment_link_url = ?,
              design_fee_payment_ref = ?
        WHERE id = ?`,
      [link.url, link.ref, meetingId],
    );

    res.json({
      success: true,
      message: link.enabled
        ? `Design-fee link (₹${DESIGNER_FEE_AMOUNT}) generated`
        : `Payment provider not enabled — recorded a placeholder link (₹${DESIGNER_FEE_AMOUNT})`,
      data: { meetingId, amount: DESIGNER_FEE_AMOUNT, url: link.url, ref: link.ref, provider: link.provider, enabled: link.enabled },
    });
  } catch (err) {
    console.error('sendDesignerFeeLink error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/telecaller/meetings/:meetingId/resend — re-send the meeting invite (email +
// WhatsApp) for an EXISTING zoom meeting, using the persisted time + the same join link.
// Nothing about the meeting changes; useful when the doctor missed/lost the first invite.
export const resendMeetingNotifications = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }
  try {
    const [meeting] = await promiseQuery(
      req.db.telecaller,
      `SELECT id, opportunity_doc_entry, meeting_at, notes, zoom_join_url
         FROM meeting_records WHERE id = ? AND meeting_type = 'zoom'`,
      [meetingId],
    );
    if (!meeting) return res.status(404).json({ success: false, message: 'Zoom meeting not found' });

    const notify = await notifyZoomMeeting(req.db.telecaller, { meeting, username: req.user?.username });
    res.json({
      success: true,
      message: 'Meeting invite resent (email + WhatsApp)',
      data: { meetingId, joinUrl: meeting.zoom_join_url, meetingWhatsApp: notify.meetingWhatsApp },
    });
  } catch (err) {
    console.error('resendMeetingNotifications error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/telecaller/meetings/:meetingId/reschedule — move an existing zoom meeting to a
// new time. The Zoom meeting itself is PATCHed (which KEEPS the same join link), the record
// is updated, and the invite is re-sent (email + WhatsApp) with the new time. Zoom API and
// the sends are non-blocking — a provider hiccup never blocks the reschedule.
export const rescheduleZoomMeeting = async (req, res) => {
  const meetingId = Number(req.params.meetingId);
  if (!Number.isInteger(meetingId)) {
    return res.status(400).json({ success: false, message: 'Invalid meeting id' });
  }
  const { meeting_at, duration_minutes, notes } = req.body || {};
  if (!meeting_at) {
    return res.status(422).json({ success: false, message: 'meeting_at is required' });
  }
  if (Number.isNaN(new Date(meeting_at).getTime())) {
    return res.status(422).json({ success: false, message: 'meeting_at is not a valid date/time' });
  }
  try {
    const [meeting] = await promiseQuery(
      req.db.telecaller,
      `SELECT id, opportunity_doc_entry, meeting_at, notes, zoom_meeting_id, zoom_join_url, duration_minutes
         FROM meeting_records WHERE id = ? AND meeting_type = 'zoom'`,
      [meetingId],
    );
    if (!meeting) return res.status(404).json({ success: false, message: 'Zoom meeting not found' });

    // Move the Zoom meeting (keeps the same join link). Non-blocking.
    let zoomUpdated = false;
    if (meeting.zoom_meeting_id) {
      try {
        await updateZoomMeeting(meeting.zoom_meeting_id, {
          startTime: meeting_at,
          durationMinutes: duration_minutes || meeting.duration_minutes || undefined,
          topic: `Chesa Dental — Zoom Consultation (Lead #${meeting.opportunity_doc_entry})`,
        });
        zoomUpdated = true;
      } catch (zErr) {
        console.warn('[zoom] reschedule update failed (non-blocking):', zErr.response?.data?.message || zErr.message);
      }
    }

    const sets = ['meeting_at = ?'];
    const params = [new Date(meeting_at)];
    if (duration_minutes !== undefined) { sets.push('duration_minutes = ?'); params.push(Number(duration_minutes) || null); }
    if (notes !== undefined) { sets.push('notes = ?'); params.push(notes || null); }
    await promiseQuery(
      req.db.telecaller,
      `UPDATE meeting_records SET ${sets.join(', ')} WHERE id = ?`,
      [...params, meetingId],
    );

    // Re-notify with the NEW time + the SAME join link.
    const fresh = { ...meeting, meeting_at, notes: notes !== undefined ? notes : meeting.notes };
    const notify = await notifyZoomMeeting(req.db.telecaller, { meeting: fresh, username: req.user?.username });

    res.json({
      success: true,
      message: 'Zoom meeting rescheduled — invite re-sent (email + WhatsApp)',
      data: {
        meetingId,
        meetingAt: meeting_at,
        zoomUpdated,
        joinUrl: meeting.zoom_join_url,
        meetingWhatsApp: notify.meetingWhatsApp,
      },
    });
  } catch (err) {
    console.error('rescheduleZoomMeeting error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
