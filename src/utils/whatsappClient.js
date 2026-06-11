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
