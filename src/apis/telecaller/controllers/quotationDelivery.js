// POST /quotations/:id/send-whatsapp — Phase 5
// Generate PDF, send via WhatsApp document template, schedule follow-ups.

import { sendWhatsAppDocument } from '../../../utils/whatsappClient.js';
import { generateQuotationPdf } from '../../../utils/quotationPdf.js';
import { followUpQueue, safeAdd } from '../../../queues/index.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const TEMPLATE_NAME = process.env.WA_QUOTE_TEMPLATE || 'chesa_quotation_v1';
const SERVER_URL = process.env.SERVER_PUBLIC_URL || 'http://localhost:4002';

const inr = (n) =>
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Follow-up schedule: T+1, T+3, T+7, T+14 days after delivery
const FOLLOW_UP_DAYS = [1, 3, 7, 14];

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
    // Fetch quotation + line items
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

    // Discount approval gate — block send if discount > threshold without approval
    const DISCOUNT_THRESHOLD = parseFloat(process.env.DISCOUNT_THRESHOLD_PCT || '15');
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

    const lineItems = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotation_line_items WHERE quotation_id = ? ORDER BY line_number',
      [qId],
    );

    // 1. Generate PDF
    const { publicUrl, fileName } = await generateQuotationPdf(quotation, lineItems);
    const fullPdfUrl = `${SERVER_URL}${publicUrl}`;

    // 2. Send via WhatsApp
    const { messageId, dryRun } = await sendWhatsAppDocument({
      to: phone,
      templateName: TEMPLATE_NAME,
      documentUrl: fullPdfUrl,
      fileName,
      variables: [
        customerName || quotation.customer_name || 'Customer',
        quotation.quote_number,
        `Rs ${inr(quotation.grand_total)}`,
      ],
    });

    // 3. Update quotation status
    await promiseQuery(
      req.db.telecaller,
      `UPDATE quotations
       SET status = 'sent', wa_message_id = ?, sent_at = NOW(), pdf_url = ?
       WHERE id = ?`,
      [messageId || null, publicUrl, qId],
    );

    // 4. Log in whatsapp_messages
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

    // 5. Schedule follow-up tasks
    const assignedTo = req.user?.username || 'unknown';
    const now = Date.now();
    for (let i = 0; i < FOLLOW_UP_DAYS.length; i++) {
      const dueMs = now + FOLLOW_UP_DAYS[i] * 86_400_000;
      const taskNumber = i + 1;

      // Insert follow-up task into DB immediately
      await promiseQuery(
        req.db.telecaller,
        `INSERT INTO follow_up_tasks
           (opportunity_doc_entry, quotation_id, task_number, due_at, assigned_to)
         VALUES (?, ?, ?, FROM_UNIXTIME(? / 1000), ?)`,
        [quotation.opportunity_doc_entry, qId, taskNumber, dueMs, assignedTo],
      );

      // Also enqueue a BullMQ delayed job for overdue detection
      await safeAdd(followUpQueue, 'followup-check', {
        opportunityDocEntry: quotation.opportunity_doc_entry,
        quotationId: qId,
        taskNumber,
      }, {
        delay: dueMs - now + 3600_000, // check 1h after due
        removeOnComplete: true,
      });
    }

    res.json({
      success: true,
      message: dryRun ? 'Quotation sent (dry-run)' : 'Quotation sent via WhatsApp',
      data: {
        quotationId: qId,
        messageId,
        dryRun: !!dryRun,
        pdfUrl: publicUrl,
        followUpsCreated: FOLLOW_UP_DAYS.length,
      },
    });
  } catch (err) {
    console.error('sendQuotationWhatsapp error:', err.response?.data || err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
