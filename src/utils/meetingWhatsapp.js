import { sendWhatsAppTemplate } from './whatsappClient.js';

const GENERIC = process.env.WHATSAPP_MEETING_TEMPLATE || 'meeting_confirmation';
const TEMPLATE_BY_TYPE = {
  zoom: process.env.WHATSAPP_MEETING_TEMPLATE_ZOOM || GENERIC,
  physical: process.env.WHATSAPP_MEETING_TEMPLATE_PHYSICAL || GENERIC,
};
const LANG = process.env.WHATSAPP_MEETING_LANG || 'en';
const DEFAULT_CC = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => pool.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

function toWhatsAppNumber(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 10) return `${DEFAULT_CC}${d}`;
  return d;
}

export async function sendMeetingWhatsApp({
  db, oppId, phone, customerName, meetingAt,
  meetingType = 'zoom', joinUrl, location, address,
}) {
  const to = toWhatsAppNumber(phone);
  if (!to) {
    console.warn(`[meeting-wa] lead ${oppId ?? '?'} has no phone — skipping WhatsApp`);
    return { ok: false, skipped: true, reason: 'no_phone' };
  }

  const dateStr = new Date(meetingAt).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  let where;
  let summary;
  if (meetingType === 'physical') {
    where = [location, address].filter(Boolean).join(' — ') || 'Venue details will be shared shortly';
    summary = `Physical meeting confirmed for ${dateStr}. Venue: ${where}.`;
  } else {
    where = joinUrl || 'The Zoom link will be shared shortly';
    summary = `Zoom consultation confirmed for ${dateStr}. Join: ${where}`;
  }

  const templateName = TEMPLATE_BY_TYPE[meetingType] || GENERIC;
  const variables = [customerName || 'Doctor', dateStr, where];

  let r;
  try {
    r = await sendWhatsAppTemplate({ to, templateName, languageCode: LANG, variables });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.error(`[meeting-wa] ${meetingType} send failed for lead ${oppId ?? '?'}:`, msg);
    return { ok: false, error: msg };
  }

  if (db && oppId) {
    try {
      await promiseQuery(
        db,
        `INSERT INTO whatsapp_messages
           (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
         VALUES (?, ?, ?, 'meeting', ?, ?)`,
        [
          oppId, to, templateName, r.messageId || null,
          JSON.stringify({
            meetingType, meetingAt,
            joinUrl: joinUrl || null, location: location || null, address: address || null,
            text: summary,
          }),
        ],
      );
    } catch (logErr) {
      console.warn(`[meeting-wa] send OK but thread log failed for lead ${oppId}:`, logErr.message);
    }
  }

  console.log(`[meeting-wa] ${meetingType} template '${templateName}' to ${to} — ${r.dryRun ? 'DRY-RUN' : r.messageId}`);
  return { ok: true, dryRun: !!r.dryRun, messageId: r.messageId || null, templateName, summary };
}
