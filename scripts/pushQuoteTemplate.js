// Push a UTILITY WhatsApp template with a DOCUMENT (PDF) header + 3 body params
// to Meta — the proper template for sending quotation PDFs (chesa's existing
// create-template only does TEXT headers, so this implements the missing
// document-header flow: resumable-upload -> header_handle -> create).
//
//   Required env (or pass via the shell):
//     WHATSAPP_ACCESS_TOKEN   bearer token (already in telecaller .env; == chesa WHATSAPP_WEBHOOK_TOKEN)
//     WHATSAPP_BUSINESS_ID    the WABA id   (NOT in any .env — provide it)
//     WHATSAPP_APP_ID         the Meta App id (needed for the resumable upload)
//   Optional: WA_TEMPLATE_NAME (default quotation_document_1), WA_TEMPLATE_LANG (default en)
//
//   node scripts/pushQuoteTemplate.js [--list]   (--list just lists existing templates)
import dotenv from 'dotenv';
dotenv.config();
import axios from 'axios';
import PDFDocument from 'pdfkit';

const GRAPH = 'https://graph.facebook.com';
const VER = 'v21.0';
const TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_WEBHOOK_TOKEN;
const WABA = process.env.WHATSAPP_BUSINESS_ID;
const NAME = process.env.WA_TEMPLATE_NAME || 'quotation_document_1';
const LANG = process.env.WA_TEMPLATE_LANG || 'en';

const die = (m) => { console.error('ERROR:', m); process.exit(1); };
if (!TOKEN) die('WHATSAPP_ACCESS_TOKEN missing');

// Body wording Meta will review. {{1}} customer, {{2}} quote number, {{3}} total.
const BODY_TEXT =
  'Hi {{1}}, your quotation {{2}} from Chesa Dental is ready. Estimated total: {{3}}. ' +
  'The detailed quotation is attached as a PDF — please review it and reply here with any questions.';
const BODY_EXAMPLE = [['Dr Sharma', 'DE-2026-06-0001', 'Rs 4,10,400']];

async function listTemplates() {
  if (!WABA) die('WHATSAPP_BUSINESS_ID (WABA id) missing — needed to list/create templates');
  const { data } = await axios.get(`${GRAPH}/${VER}/${WABA}/message_templates`, {
    params: { limit: 100, access_token: TOKEN },
  });
  console.log(`Existing templates (${data.data?.length || 0}):`);
  for (const t of data.data || []) console.log(`  - ${t.name} [${t.language}] ${t.category} ${t.status}`);
  return data.data || [];
}

// Build a tiny sample quotation PDF (Meta only needs a representative example file).
function sampledPdf() {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fontSize(20).text('Chesa Dental — Quotation', { align: 'center' });
    doc.moveDown().fontSize(11).text('Quotation No: DE-2026-06-0001');
    doc.text('Customer: Dr Sharma');
    doc.moveDown().text('Item: Dental Chair    Qty: 1    Unit: Rs 3,80,000');
    doc.text('Tax (18%): Rs 68,400');
    doc.moveDown().fontSize(13).text('Grand Total: Rs 4,10,400');
    doc.end();
  });
}

// Derive the Meta App id from the token (no need to ask for it).
async function getAppId() {
  if (process.env.WHATSAPP_APP_ID) return process.env.WHATSAPP_APP_ID;
  const { data } = await axios.get(`${GRAPH}/${VER}/debug_token`, {
    params: { input_token: TOKEN, access_token: TOKEN },
  });
  const appId = data?.data?.app_id;
  if (!appId) die('Could not derive App id from token — set WHATSAPP_APP_ID');
  console.log(`   (derived App id ${appId} from token)`);
  return appId;
}

// Meta resumable upload -> returns a header_handle for the template example.
async function uploadHeaderHandle(pdfBuffer) {
  const APP_ID = await getAppId();
  // 1) start session
  const start = await axios.post(`${GRAPH}/${VER}/${APP_ID}/uploads`, null, {
    params: {
      file_name: 'quotation_sample.pdf',
      file_length: pdfBuffer.length,
      file_type: 'application/pdf',
      access_token: TOKEN,
    },
  });
  const sessionId = start.data?.id; // e.g. "upload:abc..."
  if (!sessionId) die('No upload session id returned from Meta');
  // 2) upload bytes (note: 'OAuth <token>' scheme + file_offset:0 for the file step)
  const fin = await axios.post(`${GRAPH}/${VER}/${sessionId}`, pdfBuffer, {
    headers: { Authorization: `OAuth ${TOKEN}`, file_offset: 0, 'Content-Type': 'application/pdf' },
    maxBodyLength: Infinity,
  });
  const handle = fin.data?.h;
  if (!handle) die('No header_handle (h) returned from Meta upload');
  return handle;
}

async function createTemplate() {
  if (!WABA) die('WHATSAPP_BUSINESS_ID (WABA id) missing');
  console.log('1) sanity: listing existing templates...');
  const existing = await listTemplates();
  if (existing.some((t) => t.name === NAME)) {
    console.log(`\nTemplate "${NAME}" already exists — nothing to push.`);
    return;
  }
  console.log('\n2) generating sample PDF + uploading for the document-header example...');
  const pdf = await sampledPdf();
  const handle = await uploadHeaderHandle(pdf);
  console.log('   header_handle obtained.');
  console.log('\n3) creating template...');
  const payload = {
    name: NAME,
    category: 'UTILITY',
    language: LANG,
    components: [
      { type: 'HEADER', format: 'DOCUMENT', example: { header_handle: [handle] } },
      { type: 'BODY', text: BODY_TEXT, example: { body_text: BODY_EXAMPLE } },
    ],
  };
  const { data } = await axios.post(`${GRAPH}/${VER}/${WABA}/message_templates`, payload, {
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  });
  console.log('\n=== TEMPLATE SUBMITTED ===');
  console.log('id:', data?.id, '| status:', data?.status, '| category:', data?.category);
  console.log(`Set WA_QUOTE_TEMPLATE=${NAME} once Meta approves it.`);
}

async function main() {
  try {
    if (process.argv.includes('--list')) { await listTemplates(); return; }
    await createTemplate();
  } catch (e) {
    const err = e.response?.data?.error || e.response?.data || e.message;
    console.error('\nMeta API error:', JSON.stringify(err, null, 2));
    process.exit(1);
  }
}
main().then(() => process.exit(0));
