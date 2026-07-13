import { sendWhatsAppDocument } from '../../../utils/whatsappClient.js';
import { generateQuotationPdf } from '../../../utils/quotationPdf.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const TEMPLATE_NAME = process.env.WA_QUOTE_TEMPLATE || 'chesa_quotation_v1';
const SERVER_URL = process.env.SERVER_PUBLIC_URL || 'http://localhost:4002';

const inr = (n) =>
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const previewQuotationPdf = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  try {
    const [quotation] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotations WHERE id = ?',
      [qId],
    );
    if (!quotation) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }

    const lineItems = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotation_line_items WHERE quotation_id = ? ORDER BY line_number',
      [qId],
    );

    const { publicUrl } = await generateQuotationPdf(quotation, lineItems);
    const fullUrl = `${SERVER_URL}${publicUrl}`;

    res.json({ success: true, data: { pdfUrl: fullUrl } });
  } catch (err) {
    console.error('previewQuotationPdf error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

const _doSend = async (req, res, qId, phone, customerName) => {
  const lineItems = await promiseQuery(
    req.db.telecaller,
    'SELECT * FROM quotation_line_items WHERE quotation_id = ? ORDER BY line_number',
    [qId],
  );

  const [quotation] = await promiseQuery(
    req.db.telecaller,
    'SELECT * FROM quotations WHERE id = ?',
    [qId],
  );

  const { publicUrl, fileName } = await generateQuotationPdf(quotation, lineItems);
  const fullPdfUrl = `${SERVER_URL}${publicUrl}`;

  let messageId, dryRun;
  try {
    ({ messageId, dryRun } = await sendWhatsAppDocument({
      to: phone,
      templateName: TEMPLATE_NAME,
      documentUrl: fullPdfUrl,
      fileName,
      variables: [
        customerName || quotation.customer_name || 'Customer',
        quotation.quote_number,
        `Rs ${inr(quotation.grand_total)}`,
      ],
    }));
  } catch (sendErr) {
    await promiseQuery(
      req.db.telecaller,
      `UPDATE quotations SET status = 'failed' WHERE id = ?`,
      [qId],
    ).catch(() => {});
    throw sendErr;
  }

  await promiseQuery(
    req.db.telecaller,
    `UPDATE quotations
     SET status = 'sent', wa_message_id = ?, sent_at = NOW(), pdf_url = ?
     WHERE id = ?`,
    [messageId || null, publicUrl, qId],
  );

  await promiseQuery(
    req.db.telecaller,
    `INSERT INTO whatsapp_messages
       (opportunity_doc_entry, phone, template_name, message_type, whatsapp_message_id, payload)
     VALUES (?, ?, ?, 'quotation', ?, ?)`,
    [
      quotation.opportunity_doc_entry, phone, TEMPLATE_NAME,
      messageId || null,
      JSON.stringify({ quotationId: qId, quoteNumber: quotation.quote_number }),
    ],
  );

  return { quotationId: qId, messageId, dryRun: !!dryRun, pdfUrl: publicUrl };
};

export const sendQuotationWhatsapp = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  const { phone, customerName } = req.body || {};
  if (!phone) {
    return res.status(422).json({ success: false, message: 'phone is required' });
  }

  try {

    const [quotation] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotations WHERE id = ?',
      [qId],
    );
    if (!quotation) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }
    if (quotation.status !== 'draft') {
      return res.status(409).json({
        success: false,
        message: `Quotation already ${quotation.status} — cannot re-send`,
      });
    }

    const DISCOUNT_THRESHOLD = parseFloat(process.env.DISCOUNT_LIMIT_PCT || process.env.DISCOUNT_THRESHOLD_PCT || '15');
    const discountPct = parseFloat(quotation.discount_pct) || 0;
    if (discountPct > DISCOUNT_THRESHOLD) {
      const [approval] = await promiseQuery(
        req.db.telecaller,
        `SELECT id, status FROM discount_approvals
         WHERE quotation_id = ? AND status = 'approved'
         ORDER BY reviewed_at DESC LIMIT 1`,
        [qId],
      );
      if (!approval) {
        return res.status(403).json({
          success: false,
          message: `Discount ${discountPct}% exceeds ${DISCOUNT_THRESHOLD}% threshold — manager approval required before sending`,
          code: 'DISCOUNT_APPROVAL_REQUIRED',
        });
      }
    }

    const result = await _doSend(req, res, qId, phone, customerName);
    res.json({
      success: true,
      message: result.dryRun ? 'Quotation sent (dry-run)' : 'Quotation sent via WhatsApp',
      data: result,
    });
  } catch (err) {
    console.error('sendQuotationWhatsapp error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const retryQuotationSend = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  const { phone, customerName } = req.body || {};
  if (!phone) {
    return res.status(422).json({ success: false, message: 'phone is required' });
  }

  try {
    const [quotation] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotations WHERE id = ?',
      [qId],
    );
    if (!quotation) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }
    if (quotation.status !== 'failed') {
      return res.status(409).json({
        success: false,
        message: `Quotation status is '${quotation.status}' — retry is only allowed for 'failed' quotations`,
      });
    }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE quotations SET status = 'draft', wa_message_id = NULL WHERE id = ?`,
      [qId],
    );

    const result = await _doSend(req, res, qId, phone, customerName);
    res.json({
      success: true,
      message: result.dryRun ? 'Quotation resent (dry-run)' : 'Quotation resent via WhatsApp',
      data: result,
    });
  } catch (err) {
    console.error('retryQuotationSend error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
