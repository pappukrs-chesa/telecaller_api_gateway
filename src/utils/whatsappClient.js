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

export const sendWhatsAppTemplate = async ({ to, templateName, languageCode = 'en', variables = [] }) => {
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
