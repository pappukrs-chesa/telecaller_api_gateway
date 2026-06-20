// POST /api/telecaller/leads/:id/recovery-whatsapp
// Track1 §7.3. Sends the chesa_recovery_v1 template after 4 failed call
// attempts and starts the 60-day dormant clock if no reply within 7 days
// (reply-checker cron will set dormant_since — see cron/recoveryScanner.js).

import { sendWhatsAppTemplate } from '../../../utils/whatsappClient.js';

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
