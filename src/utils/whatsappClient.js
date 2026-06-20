// Thin WhatsApp Cloud API wrapper. Used by:
//   • recovery flow (chesa_recovery_v1 after 4 failed call attempts)
//   • drip engine (pre-approved drip templates)
//
// Until templates are approved by Meta, set DRY_RUN=true in .env to log
// instead of sending. Controllers don't need to know about this — the
// helper just returns a fake message id.

import axios from 'axios';

const WHATSAPP_URL = process.env.WHATSAPP_URL;
const ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
const DRY_RUN = process.env.WHATSAPP_DRY_RUN === 'true';
const DEFAULT_CC = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91'; // India

// WhatsApp Cloud API needs E.164 digits (no '+'). A bare local number (e.g. a
// 10-digit Indian mobile) is rejected with "(#100) ... phone number is
// malformed", so prefix the country code when it's missing.
const normalizeNumber = (to) => {
  const d = String(to || '').replace(/\D/g, '');
  if (!d) return d;
  if (d.length === 10) return `${DEFAULT_CC}${d}`;                               // 9108337755 → 919108337755
  if (d.length === 11 && d.startsWith('0')) return `${DEFAULT_CC}${d.slice(1)}`; // 09108337755 → 919108337755
  return d;                                                                       // already has a country code
};

// P4.7 — WhatsApp 24h customer-care window. Free-form (non-template) messages are
// only allowed within 24h of the customer's last inbound; template sends (all of
// our current sends) are window-exempt.
export const CARE_WINDOW_HOURS = 24;
export const isWithinCareWindow = (lastInboundAt) => {
  if (!lastInboundAt) return false;
  const last = new Date(lastInboundAt).getTime();
  if (Number.isNaN(last)) return false;
  return Date.now() - last <= CARE_WINDOW_HOURS * 3600_000;
};

// Free-text send — blocked outside the 24h window (Meta policy). Not used today
// (every send is a template), but this is the guard any future free-text reply
// must go through.
export const sendWhatsAppText = async ({ to, body, lastInboundAt }) => {
  if (!isWithinCareWindow(lastInboundAt)) {
    const err = new Error('Outside the 24h customer-care window — send a template instead');
    err.code = 'WINDOW_CLOSED';
    throw err;
  }
  to = normalizeNumber(to);
  if (!to || to.length < 10) {
    const err = new Error('Recipient phone number is missing or invalid');
    err.code = 'INVALID_RECIPIENT';
    throw err;
  }
  if (DRY_RUN || !WHATSAPP_URL || !ACCESS_TOKEN) {
    console.log(`[whatsapp:dry-run] text to=${to}: ${body}`);
    return { dryRun: true, messageId: `dry_${Date.now()}` };
  }
  const { data } = await axios.post(
    WHATSAPP_URL,
    { messaging_product: 'whatsapp', to, type: 'text', text: { body } },
    { headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 15000 },
  );
  return { dryRun: false, messageId: data?.messages?.[0]?.id };
};

export const sendWhatsAppTemplate = async ({ to, templateName, languageCode = 'en', variables = [] }) => {
  to = normalizeNumber(to);
  if (!to || to.length < 10) {
    const err = new Error('Recipient phone number is missing or invalid');
    err.code = 'INVALID_RECIPIENT';
    throw err;
  }
  if (DRY_RUN || !WHATSAPP_URL || !ACCESS_TOKEN) {
    console.log(`[whatsapp:dry-run] template=${templateName} to=${to} vars=${JSON.stringify(variables)}`);
    return { dryRun: true, messageId: `dry_${Date.now()}` };
  }

  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode },
      components: variables.length
        ? [
            {
              type: 'body',
              parameters: variables.map((v) => ({ type: 'text', text: String(v) })),
            },
          ]
        : undefined,
    },
  };

  const { data } = await axios.post(WHATSAPP_URL, payload, {
    headers: {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  });

  return { dryRun: false, messageId: data?.messages?.[0]?.id };
};

/**
 * Send a WhatsApp template with a document header (e.g. quotation PDF).
 * The template must be pre-approved in Meta Business Manager with a document
 * header component.
 *
 * @param {object} opts
 * @param {string} opts.to — phone number (E.164)
 * @param {string} opts.templateName — Meta-approved template name
 * @param {string} opts.languageCode — default 'en'
 * @param {string} opts.documentUrl — publicly accessible URL of the PDF
 * @param {string} opts.fileName — display name for the document
 * @param {string[]} opts.variables — body template variables
 */
export const sendWhatsAppDocument = async ({
  to, templateName, languageCode = 'en',
  documentUrl, fileName, variables = [],
}) => {
  to = normalizeNumber(to);
  if (!to || to.length < 10) {
    const err = new Error('Recipient phone number is missing or invalid');
    err.code = 'INVALID_RECIPIENT';
    throw err;
  }
  if (DRY_RUN || !WHATSAPP_URL || !ACCESS_TOKEN) {
    console.log(`[whatsapp:dry-run] doc-template=${templateName} to=${to} file=${fileName}`);
    return { dryRun: true, messageId: `dry_${Date.now()}` };
  }

  const components = [];

  // Document header
  if (documentUrl) {
    components.push({
      type: 'header',
      parameters: [{
        type: 'document',
        document: { link: documentUrl, filename: fileName || 'quotation.pdf' },
      }],
    });
  }

  // Body variables
  if (variables.length) {
    components.push({
      type: 'body',
      parameters: variables.map((v) => ({ type: 'text', text: String(v) })),
    });
  }

  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode },
      components: components.length ? components : undefined,
    },
  };

  const { data } = await axios.post(WHATSAPP_URL, payload, {
    headers: {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  });

  return { dryRun: false, messageId: data?.messages?.[0]?.id };
};
