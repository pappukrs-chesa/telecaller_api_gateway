// Generate a professional quotation PDF using pdfkit.
// Returns the file path (relative to uploads dir).

import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UPLOADS_BASE = path.resolve(
  __dirname, '..', '..',
  process.env.UPLOADS_DIR || './uploads',
);
const QUOTES_DIR = path.join(UPLOADS_BASE, 'quotations');
if (!fs.existsSync(QUOTES_DIR)) fs.mkdirSync(QUOTES_DIR, { recursive: true });

const PUBLIC_PREFIX = `${process.env.UPLOADS_PUBLIC_PREFIX || '/uploads'}/quotations`;

const inr = (n) =>
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Generate quotation PDF.
 * @param {object} quotation — row from quotations table
 * @param {Array}  lineItems — rows from quotation_line_items
 * @returns {{ filePath: string, publicUrl: string, fileName: string }}
 */
export async function generateQuotationPdf(quotation, lineItems) {
  const fileName = `${quotation.quote_number}-v${quotation.version}.pdf`;
  const filePath = path.join(QUOTES_DIR, fileName);
  const publicUrl = `${PUBLIC_PREFIX}/${fileName}`;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    // ── Header ──────────────────────────────────────────────
    doc.fontSize(20).font('Helvetica-Bold').text('QUOTATION', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(10).font('Helvetica').fillColor('#666666')
      .text('Chesa Dental Care', { align: 'center' });
    doc.moveDown(1);

    // ── Quote info box ──────────────────────────────────────
    doc.fillColor('#000000');
    const topY = doc.y;
    doc.font('Helvetica-Bold').fontSize(9).text('Quote Number:', 50, topY);
    doc.font('Helvetica').text(quotation.quote_number, 150, topY);

    doc.font('Helvetica-Bold').text('Version:', 50, topY + 14);
    doc.font('Helvetica').text(`v${quotation.version}`, 150, topY + 14);

    doc.font('Helvetica-Bold').text('Date:', 50, topY + 28);
    doc.font('Helvetica').text(new Date(quotation.created_at).toLocaleDateString('en-IN'), 150, topY + 28);

    doc.font('Helvetica-Bold').text('Valid Until:', 50, topY + 42);
    doc.font('Helvetica').text(new Date(quotation.validity_date).toLocaleDateString('en-IN'), 150, topY + 42);

    // Right side
    doc.font('Helvetica-Bold').text('Customer:', 320, topY);
    doc.font('Helvetica').text(quotation.customer_name || quotation.customer_card_code, 400, topY, { width: 150 });

    doc.font('Helvetica-Bold').text('Card Code:', 320, topY + 14);
    doc.font('Helvetica').text(quotation.customer_card_code, 400, topY + 14);

    doc.font('Helvetica-Bold').text('Payment Terms:', 320, topY + 28);
    doc.font('Helvetica').text(quotation.payment_terms, 400, topY + 28);

    doc.y = topY + 70;

    // ── Divider ─────────────────────────────────────────────
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cccccc').stroke();
    doc.moveDown(0.8);

    // ── Table header ────────────────────────────────────────
    const tableTop = doc.y;
    const col = { num: 50, item: 75, desc: 150, qty: 320, price: 365, tax: 420, total: 475 };

    doc.font('Helvetica-Bold').fontSize(8).fillColor('#333333');
    doc.text('#', col.num, tableTop);
    doc.text('Item Code', col.item, tableTop);
    doc.text('Description', col.desc, tableTop, { width: 165 });
    doc.text('Qty', col.qty, tableTop, { width: 40, align: 'center' });
    doc.text('Unit Price', col.price, tableTop, { width: 50, align: 'right' });
    doc.text('Tax', col.tax, tableTop, { width: 50, align: 'right' });
    doc.text('Total', col.total, tableTop, { width: 70, align: 'right' });

    doc.y = tableTop + 14;
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#eeeeee').stroke();
    doc.y += 6;

    // ── Table rows ──────────────────────────────────────────
    doc.font('Helvetica').fontSize(8).fillColor('#000000');
    for (const item of lineItems) {
      const rowY = doc.y;
      if (rowY > 720) { doc.addPage(); doc.y = 50; }
      const y = doc.y;

      doc.text(String(item.line_number), col.num, y);
      doc.text(item.item_code, col.item, y, { width: 70 });
      doc.text(item.description || '-', col.desc, y, { width: 165 });
      doc.text(String(item.quantity), col.qty, y, { width: 40, align: 'center' });
      doc.text(inr(item.unit_price), col.price, y, { width: 50, align: 'right' });
      doc.text(inr(item.tax_amount), col.tax, y, { width: 50, align: 'right' });
      doc.text(inr(item.line_total), col.total, y, { width: 70, align: 'right' });

      doc.y = y + 16;
    }

    // ── Divider ─────────────────────────────────────────────
    doc.moveDown(0.5);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cccccc').stroke();
    doc.moveDown(0.8);

    // ── Totals ──────────────────────────────────────────────
    const totalsX = 400;
    const valuesX = 475;
    doc.font('Helvetica').fontSize(9);

    doc.text('Subtotal:', totalsX, doc.y, { width: 70, align: 'right' });
    doc.text(`Rs ${inr(quotation.subtotal)}`, valuesX, doc.y - doc.currentLineHeight(), { width: 70, align: 'right' });
    doc.moveDown(0.3);

    if (Number(quotation.discount_pct) > 0) {
      doc.text(`Discount (${quotation.discount_pct}%):`, totalsX, doc.y, { width: 70, align: 'right' });
      doc.text(`-Rs ${inr(quotation.discount_amount)}`, valuesX, doc.y - doc.currentLineHeight(), { width: 70, align: 'right' });
      doc.moveDown(0.3);
    }

    doc.text('Tax:', totalsX, doc.y, { width: 70, align: 'right' });
    doc.text(`Rs ${inr(quotation.tax_total)}`, valuesX, doc.y - doc.currentLineHeight(), { width: 70, align: 'right' });
    doc.moveDown(0.5);

    doc.font('Helvetica-Bold').fontSize(11);
    doc.text('Grand Total:', totalsX - 20, doc.y, { width: 90, align: 'right' });
    doc.text(`Rs ${inr(quotation.grand_total)}`, valuesX, doc.y - doc.currentLineHeight(), { width: 70, align: 'right' });

    // ── Footer ──────────────────────────────────────────────
    doc.moveDown(3);
    doc.font('Helvetica').fontSize(8).fillColor('#999999');
    doc.text('This is a system-generated quotation from Chesa Dental Care CRM.', 50, doc.y, { align: 'center' });

    doc.end();
    stream.on('finish', () => resolve({ filePath, publicUrl, fileName }));
    stream.on('error', reject);
  });
}
