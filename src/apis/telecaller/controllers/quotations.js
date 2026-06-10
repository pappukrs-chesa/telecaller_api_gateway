// CRUD for quotations — Phase 4 (SOP §5: Quotation Builder).
//
// Endpoints:
//   POST   /quotations              — create quotation + line items
//   GET    /quotations/:id          — get quotation with line items
//   PUT    /quotations/:id          — create new version (previous immutable)
//   GET    /leads/:id/quotations    — list latest quotations for a lead
//   POST   /quotations/:id/sync-sap — push to SAP Service Layer
//   GET    /quotations/:id/versions — version history

import redis, { isRedisReady } from '../../../config/redis.js';
import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// ── Quote Number Generator ────────────────────────────────────────────
// Format: DE-YYYY-MM-XXXX (sequential via Redis INCR, MySQL fallback).
const generateQuoteNumber = async (db) => {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = `DE-${yyyy}-${mm}`;

  // Highest sequence already persisted for this month (suffix after the last
  // '-'). Used to self-heal a Redis counter that lags the DB (e.g. a fresh or
  // flushed Redis on a server whose DB already has quotes for the month).
  const maxRow = await promiseQuery(
    db,
    `SELECT MAX(CAST(SUBSTRING_INDEX(quote_number, '-', -1) AS UNSIGNED)) AS maxseq
       FROM quotations WHERE quote_number LIKE ?`,
    [`${prefix}-%`],
  );
  const dbMax = Number(maxRow[0]?.maxseq) || 0;

  let seq;
  if (isRedisReady() && redis) {
    const key = `quote_counter:${yyyy}:${mm}`;
    seq = await redis.incr(key);
    // Auto-expire after 60 days so stale counters don't linger
    if (seq === 1) await redis.expire(key, 60 * 24 * 60 * 60);
    // Self-heal: never emit a sequence at/under the DB max (which would collide
    // on the unique quote_number index) — fast-forward Redis past it.
    if (seq <= dbMax) {
      seq = dbMax + 1;
      await redis.set(key, seq, 'EX', 60 * 24 * 60 * 60);
    }
  } else {
    seq = dbMax + 1;
  }

  return `${prefix}-${String(seq).padStart(4, '0')}`;
};

// ── Totals Calculator ─────────────────────────────────────────────────
const processLineItems = (lineItems) => {
  let subtotal = 0;
  let taxTotal = 0;
  const items = lineItems.map((item, idx) => {
    const qty = parseInt(item.quantity, 10) || 1;
    const unitPrice = parseFloat(item.unitPrice) || 0;
    const lineTotal = qty * unitPrice;
    const taxAmount = parseFloat(item.taxAmount) || 0;
    subtotal += lineTotal;
    taxTotal += taxAmount;
    return {
      lineNumber: idx + 1,
      itemCode: item.itemCode,
      description: item.description || null,
      quantity: qty,
      unitPrice,
      taxGroup: (item.taxGroup && item.taxGroup !== 'NONE') ? item.taxGroup : null,
      taxAmount,
      lineTotal,
    };
  });
  return { items, subtotal, taxTotal };
};

const insertLineItems = async (db, quotationId, items) => {
  if (!items.length) return;
  const values = items.map((it) => [
    quotationId, it.lineNumber, it.itemCode, it.description,
    it.quantity, it.unitPrice, it.taxGroup, it.taxAmount, it.lineTotal,
  ]);
  const placeholders = values.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
  await promiseQuery(
    db,
    `INSERT INTO quotation_line_items
       (quotation_id, line_number, item_code, description,
        quantity, unit_price, tax_group, tax_amount, line_total)
     VALUES ${placeholders}`,
    values.flat(),
  );
};

// ── POST /quotations ──────────────────────────────────────────────────
export const createQuotation = async (req, res) => {
  const {
    opportunityDocEntry, customerCardCode, customerName,
    lineItems, validityDate, paymentTerms,
    discountPct, meetingId,
  } = req.body || {};

  if (!opportunityDocEntry || !lineItems?.length || !validityDate || !paymentTerms) {
    return res.status(422).json({
      success: false,
      message: 'opportunityDocEntry, lineItems[], validityDate, and paymentTerms are required',
    });
  }

  try {
    // If customerCardCode not provided, look it up from lead_extensions
    let cardCode = customerCardCode;
    let custName = customerName;
    if (!cardCode) {
      const [ext] = await promiseQuery(
        req.db.telecaller,
        'SELECT customer_card_code, customer_name FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
        [opportunityDocEntry],
      );
      if (ext) {
        cardCode = ext.customer_card_code || `LEAD-${opportunityDocEntry}`;
        custName = custName || ext.customer_name || null;
      } else {
        cardCode = `LEAD-${opportunityDocEntry}`;
      }
    }

    const quoteNumber = await generateQuoteNumber(req.db.telecaller);
    const discount = Math.max(0, Math.min(100, parseFloat(discountPct) || 0));
    const { items, subtotal, taxTotal } = processLineItems(lineItems);
    const discountAmount = Math.round(subtotal * (discount / 100) * 100) / 100;
    const grandTotal = Math.round((subtotal - discountAmount + taxTotal) * 100) / 100;

    const insertResult = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO quotations
         (opportunity_doc_entry, quote_number, version, is_latest,
          customer_card_code, customer_name,
          subtotal, discount_pct, discount_amount, tax_total, grand_total,
          validity_date, payment_terms, status, created_by)
       VALUES (?, ?, 1, TRUE, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
      [
        opportunityDocEntry, quoteNumber,
        cardCode, custName || null,
        subtotal, discount, discountAmount, taxTotal, grandTotal,
        validityDate, paymentTerms,
        req.user?.username || 'unknown',
      ],
    );
    const quotationId = insertResult.insertId;

    await insertLineItems(req.db.telecaller, quotationId, items);

    // Link quotation to the meeting that triggered it (clears quote SLA)
    if (meetingId) {
      await promiseQuery(
        req.db.telecaller,
        'UPDATE meeting_records SET quotation_id = ? WHERE id = ? AND opportunity_doc_entry = ?',
        [quotationId, meetingId, opportunityDocEntry],
      );
    }

    res.status(201).json({
      success: true,
      message: 'Quotation created',
      data: { quotationId, quoteNumber, version: 1, grandTotal },
    });
  } catch (err) {
    console.error('createQuotation error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /quotations/:id ───────────────────────────────────────────────
export const getQuotation = async (req, res) => {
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

    res.json({ success: true, data: { ...quotation, lineItems } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /quotations/:id ──────────────────────────────────────────────
// Creates a new version. Previous version becomes immutable (is_latest=FALSE).
export const updateQuotation = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  const { lineItems, validityDate, paymentTerms, discountPct, customerCardCode, customerName } = req.body || {};
  if (!lineItems?.length) {
    return res.status(422).json({ success: false, message: 'lineItems[] is required' });
  }

  try {
    const [current] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotations WHERE id = ? AND is_latest = TRUE',
      [qId],
    );
    if (!current) {
      return res.status(404).json({ success: false, message: 'Quotation not found or not the latest version' });
    }

    const newVersion = current.version + 1;
    const discount = Math.max(0, Math.min(100, parseFloat(discountPct ?? current.discount_pct) || 0));
    const { items, subtotal, taxTotal } = processLineItems(lineItems);
    const discountAmount = Math.round(subtotal * (discount / 100) * 100) / 100;
    const grandTotal = Math.round((subtotal - discountAmount + taxTotal) * 100) / 100;

    // Mark old version as not latest
    await promiseQuery(req.db.telecaller, 'UPDATE quotations SET is_latest = FALSE WHERE id = ?', [qId]);

    // Insert new version
    const insertResult = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO quotations
         (opportunity_doc_entry, quote_number, version, is_latest,
          customer_card_code, customer_name,
          subtotal, discount_pct, discount_amount, tax_total, grand_total,
          validity_date, payment_terms, status, created_by)
       VALUES (?, ?, ?, TRUE, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
      [
        current.opportunity_doc_entry, current.quote_number, newVersion,
        customerCardCode || current.customer_card_code,
        customerName || current.customer_name,
        subtotal, discount, discountAmount, taxTotal, grandTotal,
        validityDate || current.validity_date,
        paymentTerms || current.payment_terms,
        req.user?.username || 'unknown',
      ],
    );
    const newId = insertResult.insertId;

    await insertLineItems(req.db.telecaller, newId, items);

    // Update meeting reference to point to new version
    await promiseQuery(
      req.db.telecaller,
      'UPDATE meeting_records SET quotation_id = ? WHERE quotation_id = ?',
      [newId, qId],
    );

    res.json({
      success: true,
      message: `Quotation updated to v${newVersion}`,
      data: { quotationId: newId, previousId: qId, quoteNumber: current.quote_number, version: newVersion, grandTotal },
    });
  } catch (err) {
    console.error('updateQuotation error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /leads/:id/quotations ─────────────────────────────────────────
export const getLeadQuotations = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  try {
    const quotations = await promiseQuery(
      req.db.telecaller,
      `SELECT * FROM quotations
       WHERE opportunity_doc_entry = ? AND is_latest = TRUE
       ORDER BY created_at DESC`,
      [oppId],
    );
    res.json({ success: true, data: quotations });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /quotations/:id/versions ──────────────────────────────────────
export const getQuotationVersions = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  try {
    // First get the quote_number from this quotation
    const [ref] = await promiseQuery(req.db.telecaller, 'SELECT quote_number FROM quotations WHERE id = ?', [qId]);
    if (!ref) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }

    const versions = await promiseQuery(
      req.db.telecaller,
      `SELECT id, quote_number, version, is_latest, subtotal, discount_pct,
              discount_amount, tax_total, grand_total, status, created_by, created_at
       FROM quotations WHERE quote_number = ? ORDER BY version DESC`,
      [ref.quote_number],
    );

    res.json({ success: true, data: versions });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── POST /quotations/:id/sync-sap ────────────────────────────────────
// Push quotation to SAP Service Layer as a Quotation document.
export const syncQuotationToSap = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  try {
    const [quotation] = await promiseQuery(req.db.telecaller, 'SELECT * FROM quotations WHERE id = ?', [qId]);
    if (!quotation) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }
    if (quotation.sap_doc_entry) {
      return res.status(409).json({
        success: false,
        message: `Already synced to SAP (DocEntry: ${quotation.sap_doc_entry})`,
      });
    }

    const lineItems = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM quotation_line_items WHERE quotation_id = ? ORDER BY line_number',
      [qId],
    );

    const sapPayload = {
      CardCode: quotation.customer_card_code,
      DocDueDate: quotation.validity_date,
      Comments: `CRM Quote: ${quotation.quote_number} v${quotation.version}`,
      DocumentLines: lineItems.map((item) => ({
        ItemCode: item.item_code,
        Quantity: item.quantity,
        UnitPrice: parseFloat(item.unit_price),
        ...(item.tax_group ? { VatGroup: item.tax_group } : {}),
      })),
    };

    const sapResp = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'post',
      url: `${BASE_URL}/Quotations`,
      data: sapPayload,
    });

    const sapDocEntry = sapResp.data?.DocEntry;
    if (!sapDocEntry) {
      throw new Error('SAP did not return a DocEntry for the quotation');
    }

    await promiseQuery(req.db.telecaller, 'UPDATE quotations SET sap_doc_entry = ? WHERE id = ?', [sapDocEntry, qId]);

    res.json({
      success: true,
      message: 'Quotation synced to SAP',
      data: { quotationId: qId, sapDocEntry },
    });
  } catch (err) {
    console.error('syncQuotationToSap error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to sync quotation to SAP',
      error: err.response?.data || err.message,
    });
  }
};
