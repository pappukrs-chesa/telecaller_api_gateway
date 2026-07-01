// Meeting notification over WhatsApp.
//
// A booked meeting is a BUSINESS-INITIATED message, so it goes out as a Meta-APPROVED
// TEMPLATE (window-exempt — no 24h care-window gating). The content differs by type:
//   • physical → the venue + date/time ("details")
//   • zoom     → the join link + date/time
//
// Every send is LOGGED to whatsapp_messages (message_type='meeting') so it shows up in
// the lead's Replies thread with delivery receipts, exactly like recovery/quotation sends.
//
// Non-blocking: a WhatsApp failure NEVER breaks the booking — this returns a structured
// { ok, ... } result the caller reports; it does not throw.
//
// Templates (each Meta-approved with 3 BODY vars, in order):
//   {{1}} = customer/doctor name
//   {{2}} = meeting date & time (pre-formatted, e.g. "12 Jul 2026, 04:30 pm")
//   {{3}} = join link (zoom) OR venue text (physical)
// Env (all optional — sensible defaults so DRY-RUN works with no config change):
//   WHATSAPP_MEETING_TEMPLATE_ZOOM     — zoom template name
//   WHATSAPP_MEETING_TEMPLATE_PHYSICAL — physical template name
//   WHATSAPP_MEETING_TEMPLATE          — fallback for both (legacy, default 'meeting_confirmation')
// Until templates are approved, set WHATSAPP_DRY_RUN=true to log instead of sending.

import { sendWhatsAppTemplate } from './whatsappClient.js';

const GENERIC = process.env.WHATSAPP_MEETING_TEMPLATE || 'meeting_confirmation';
const TEMPLATE_BY_TYPE = {
  zoom: process.env.WHATSAPP_MEETING_TEMPLATE_ZOOM || GENERIC,
  physical: process.env.WHATSAPP_MEETING_TEMPLATE_PHYSICAL || GENERIC,
};
const LANG = process.env.WHATSAPP_MEETING_LANG || 'en';
const DEFAULT_CC = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91'; // India

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => pool.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

// Normalize to E.164 digits (no '+'). Bare 10-digit Indian numbers get the country
// code prefixed; numbers that already include it are left as-is.
function toWhatsAppNumber(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 10) return `${DEFAULT_CC}${d}`;
  return d;
}

/**
 * Send (and log) the meeting-confirmation WhatsApp to the customer.
 * @param {object} o
 * @param {object} [o.db]           — telecaller MySQL pool (req.db.telecaller) — enables thread logging
 * @param {number} [o.oppId]        — lead opportunity_doc_entry (for the log row)
 * @param {string} o.phone          — customer phone/WhatsApp (any format)
 * @param {string} o.customerName   — doctor / lead name
 * @param {Date|string} o.meetingAt
 * @param {'zoom'|'physical'} [o.meetingType]
 * @param {string} [o.joinUrl]      — Zoom join link (zoom only)
 * @param {string} [o.location]     — venue label (physical only)
 * @param {string} [o.address]      — venue address (physical only)
 * @returns {Promise<{ok:boolean, dryRun?:boolean, messageId?:string|null, templateName?:string, summary?:string, skipped?:boolean, reason?:string, error?:string}>}
 */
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

  // 3rd body variable + the human-readable thread summary differ by meeting type.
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

  // Log to the WhatsApp thread (so it renders in the Replies chat + gets delivery
  // receipts). Best-effort — a logging failure must not turn a successful send into
  // an error the rep sees.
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
