// POST /api/telecaller/leads/:id/recovery-whatsapp
// Track1 §7.3. Sends the chesa_recovery_v1 template after 4 failed call
// attempts and starts the 60-day dormant clock if no reply within 7 days
// (reply-checker cron will set dormant_since — see cron/recoveryScanner.js).

import { sendWhatsAppTemplate } from '../../../utils/whatsappClient.js';
import { withTransaction } from '../../../utils/withTransaction.js';
import { reseedFirstContact, scheduleCallNudge } from './firstContact.js';
import { toIST } from '../../../utils/istClock.js';

const FIRST_CONTACT_AUTOMATION = process.env.FIRST_CONTACT_AUTOMATION === 'true';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const sendRecoveryWhatsapp = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  // Pull phone + name from SAP-cached fields. For now we accept them from
  // the request body so the frontend (which already has them in context)
  // doesn't trigger an extra SAP call.
  const { phone, dentistName, telecallerName, equipmentInterest } = req.body || {};
  if (!phone) {
    return res.status(422).json({ success: false, message: 'phone is required' });
  }
  // Guard against placeholder/empty numbers (e.g. "—") that would reach Meta as
  // an empty `to` ("The parameter to is required").
  if (String(phone).replace(/\D/g, '').length < 10) {
    return res.status(422).json({
      success: false,
      message: 'This lead has no valid phone number — add a mobile number before sending WhatsApp',
    });
  }

  // P5.7a — never message a lead who opted out of WhatsApp.
  const optRows = await promiseQuery(
    req.db.telecaller,
    `SELECT whatsapp_opted_out FROM lead_extensions WHERE opportunity_doc_entry = ?`,
    [oppId],
  );
  if (optRows[0]?.whatsapp_opted_out) {
    return res.status(409).json({ success: false, error: 'opted_out', message: 'This lead opted out of WhatsApp — cannot send.' });
  }

  try {
    const { messageId, dryRun } = await sendWhatsAppTemplate({
      to: phone,
      templateName: 'chesa_recovery_v1',
      languageCode: 'en',
      variables: [
        dentistName || 'Doctor',
        telecallerName || req.user?.username || 'Chesa Team',
        equipmentInterest || 'dental equipment',
      ],
    });

    await promiseQuery(
      req.db.telecaller,
      `INSERT INTO whatsapp_messages
         (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
       VALUES (?, ?, 'chesa_recovery_v1', 'recovery', ?, ?)`,
      [oppId, phone, messageId || null, JSON.stringify(req.body)],
    );

    await promiseQuery(
      req.db.telecaller,
      `INSERT INTO lead_attempts
         (opportunity_doc_entry, attempt_type, attempt_number, outcome, attempted_by, notes)
       VALUES (?, 'whatsapp_recovery', 1, 'no_response', ?, 'Recovery WhatsApp sent')`,
      [oppId, req.user?.username || 'system'],
    );

    res.status(201).json({
      success: true,
      message: dryRun ? 'Recovery WhatsApp queued (dry-run)' : 'Recovery WhatsApp sent',
      data: { messageId, dryRun: !!dryRun },
    });
  } catch (err) {
    // Surface the actual provider (Meta) error instead of a blanket 500 with a
    // hidden payload. An upstream rejection (bad recipient, template) is a 502,
    // not an internal error.
    const providerErr = err.response?.data?.error;
    console.error('sendRecoveryWhatsapp error:', providerErr || err.message);
    if (providerErr || err.response) {
      return res.status(502).json({
        success: false,
        code: 'WHATSAPP_SEND_FAILED',
        message: `Recovery WhatsApp could not be sent: ${providerErr?.message || err.message}`,
        providerError: providerErr || null,
      });
    }
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/telecaller/leads/:id/recover-number — P5.3. A wrong number was
// corrected within the 7-day window: update the contact, clear the wrong-number
// state, and re-enter FIRST CONTACT on the new number.
export const recoverNumber = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const { phone, whatsappNumber } = req.body || {};
  if (!phone || String(phone).replace(/\D/g, '').length < 10) {
    return res.status(422).json({ success: false, message: 'A valid phone number is required' });
  }
  try {
    // Everything in ONE transaction so a recovered lead is never left half-fixed
    // (corrected number but still call-locked, or unlocked but not back on the worklist).
    const assignedTo = await withTransaction(req.db.telecaller, async (tx) => {
      // 1) Correct the contact + clear the wrong-number park state. Un-archive a lead
      //    that already hit the 7-day recovery timeout (stage='archived') so it's callable
      //    again — otherwise logAttempt's parked-lead guard would reject the first call.
      const upd = await tx.query(
        `UPDATE lead_extensions
            SET phone = ?, whatsapp_number = COALESCE(?, ?), phone_verified = TRUE,
                wrong_number_at = NULL, dormant_since = NULL, archive_reason = NULL,
                stage = IF(stage = 'archived', 'new', stage)
          WHERE opportunity_doc_entry = ?`,
        [phone, whatsappNumber || null, phone, oppId],
      );
      if (!upd.affectedRows) { const e = new Error('Lead not found'); e.code = 'LEAD_NOT_FOUND'; throw e; }

      // 2) The wrong number was dialled, not this one — VOID those call attempts so the
      //    Smart Call Log stops locking calling on the corrected number. The disposition
      //    state machine reads only non-superseded rows, so this gives a clean slate;
      //    the rows stay in the table (append-only history) for audit.
      await tx.query(
        `UPDATE lead_attempts SET superseded_at = NOW()
          WHERE opportunity_doc_entry = ? AND attempt_type IN ('call','retry_call') AND superseded_at IS NULL`,
        [oppId],
      );

      // 3) Put the lead straight back on the rep's Calls-Due worklist so they call the
      //    corrected number NOW — ungated (independent of the first-contact automation
      //    flag). A pending first_contact nudge scheduled now surfaces in Calls Due today.
      const [row] = await tx.query(
        `SELECT assigned_to FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
        [oppId],
      );
      const owner = row?.assigned_to || req.user?.username || null;
      await scheduleCallNudge(tx, {
        oppId, reason: 'first_contact', touchIndex: 0,
        scheduledAt: toIST().format('YYYY-MM-DD HH:mm:ss'), slot: 'absolute', assignedTo: owner,
      });

      // 4) When the automated cadence is on, also restart the campaign so the later
      //    touches (1..5) follow on the corrected number.
      if (FIRST_CONTACT_AUTOMATION) await reseedFirstContact(tx, oppId);
      return owner;
    });

    res.json({
      success: true,
      message: 'Number recovered — added to Calls Due. Call the corrected number now.',
      data: { opportunityDocEntry: oppId, assignedTo },
    });
  } catch (err) {
    if (err.code === 'LEAD_NOT_FOUND') {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
    console.error('recoverNumber error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
