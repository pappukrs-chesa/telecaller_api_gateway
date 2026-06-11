// Meeting notification over WhatsApp.
// Sends a Meta-approved template to the doctor (lead) with the meeting details
// when a Zoom/physical meeting is scheduled. Non-blocking — errors are logged.
//
// Requires a Meta-approved template (default name: WHATSAPP_MEETING_TEMPLATE)
// with 3 BODY variables, in this order:
//   {{1}} = customer/doctor name
//   {{2}} = meeting date & time (already formatted, e.g. "12 Jun 2026, 4:30 pm")
//   {{3}} = join link (Zoom) — for a physical meeting this is the location text
// Until the template is approved, set WHATSAPP_DRY_RUN=true to log instead.

import { sendWhatsAppTemplate } from './whatsappClient.js';

const TEMPLATE = process.env.WHATSAPP_MEETING_TEMPLATE || 'meeting_confirmation';
const LANG = process.env.WHATSAPP_MEETING_LANG || 'en';
const DEFAULT_CC = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91'; // India

// Normalize to E.164 digits (no '+'). Bare 10-digit Indian numbers get the
// country code prefixed; numbers that already include it are left as-is.
function toWhatsAppNumber(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 10) return `${DEFAULT_CC}${d}`;
  return d;
}

/**
 * @param {object} o
 * @param {string} o.phone        — doctor's phone/WhatsApp number (any format)
 * @param {string} o.customerName — doctor / lead name
 * @param {Date|string} o.meetingAt
 * @param {string} [o.joinUrl]    — Zoom join link (or a location string for physical)
 * @param {'zoom'|'physical'} [o.meetingType]
 * @returns {Promise<{dryRun:boolean,messageId:string}|undefined>}
 */
export async function sendMeetingWhatsApp({ phone, customerName, meetingAt, joinUrl, meetingType = 'zoom' }) {
  const to = toWhatsAppNumber(phone);
  if (!to) {
    console.warn('[meeting-wa] no phone number on the lead — skipping WhatsApp');
    return;
  }

  const dateStr = new Date(meetingAt).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const linkOrPlace = joinUrl || 'The details will be shared shortly';

  const variables = [customerName || 'Doctor', dateStr, linkOrPlace];

  try {
    const r = await sendWhatsAppTemplate({ to, templateName: TEMPLATE, languageCode: LANG, variables });
    console.log(`[meeting-wa] ${meetingType} template '${TEMPLATE}' to ${to} — ${r.dryRun ? 'DRY-RUN' : r.messageId}`);
    return r;
  } catch (err) {
    console.error('[meeting-wa] send failed:', err.response?.data?.error?.message || err.message);
  }
}
