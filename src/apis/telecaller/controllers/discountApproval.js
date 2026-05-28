// Discount approval workflow — Phase 6 (SOP Section 7).
//
// Endpoints:
//   GET  /config/discount-limit              — current threshold
//   GET  /quotations/:id/approval-status     — approval status for a quotation
//   POST /quotations/:id/request-approval    — request manager approval
//   PUT  /approvals/:id/approve              — manager approves
//   PUT  /approvals/:id/reject               — manager rejects
//   GET  /approvals/pending                  — all pending (manager view)

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const DISCOUNT_THRESHOLD = parseFloat(process.env.DISCOUNT_THRESHOLD_PCT || '15');

// ── GET /config/discount-limit ──────────────────────────────────────
export const getDiscountLimit = (req, res) => {
  res.json({
    success: true,
    data: { thresholdPct: DISCOUNT_THRESHOLD },
  });
};

// ── GET /quotations/:id/approval-status ─────────────────────────────
export const getApprovalStatus = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  try {
    const [quotation] = await promiseQuery(
      req.db.telecaller,
      'SELECT id, discount_pct FROM quotations WHERE id = ?',
      [qId],
    );
    if (!quotation) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }

    const discountPct = parseFloat(quotation.discount_pct) || 0;
    const needsApproval = discountPct > DISCOUNT_THRESHOLD;

    const [approval] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM discount_approvals WHERE quotation_id = ? ORDER BY requested_at DESC LIMIT 1',
      [qId],
    );

    res.json({
      success: true,
      data: {
        quotationId: qId,
        discountPct,
        thresholdPct: DISCOUNT_THRESHOLD,
        needsApproval,
        approval: approval || null,
        canSend: !needsApproval || (approval?.status === 'approved'),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── POST /quotations/:id/request-approval ───────────────────────────
export const requestApproval = async (req, res) => {
  const qId = Number(req.params.id);
  if (!Number.isInteger(qId)) {
    return res.status(400).json({ success: false, message: 'Invalid quotation id' });
  }

  try {
    const [quotation] = await promiseQuery(
      req.db.telecaller,
      'SELECT id, discount_pct FROM quotations WHERE id = ?',
      [qId],
    );
    if (!quotation) {
      return res.status(404).json({ success: false, message: 'Quotation not found' });
    }

    const discountPct = parseFloat(quotation.discount_pct) || 0;
    if (discountPct <= DISCOUNT_THRESHOLD) {
      return res.status(409).json({
        success: false,
        message: `Discount ${discountPct}% is within the ${DISCOUNT_THRESHOLD}% threshold — no approval needed`,
      });
    }

    // Check for existing pending
    const [existing] = await promiseQuery(
      req.db.telecaller,
      'SELECT id FROM discount_approvals WHERE quotation_id = ? AND status = ?',
      [qId, 'pending'],
    );
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'Approval already pending for this quotation',
      });
    }

    const result = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO discount_approvals
         (quotation_id, discount_pct, threshold_pct, requested_by)
       VALUES (?, ?, ?, ?)`,
      [qId, discountPct, DISCOUNT_THRESHOLD, req.user?.username || 'unknown'],
    );

    res.status(201).json({
      success: true,
      message: 'Discount approval requested',
      data: { approvalId: result.insertId, discountPct, thresholdPct: DISCOUNT_THRESHOLD },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /approvals/:id/approve ──────────────────────────────────────
export const approveDiscount = async (req, res) => {
  const aId = Number(req.params.id);
  if (!Number.isInteger(aId)) {
    return res.status(400).json({ success: false, message: 'Invalid approval id' });
  }

  const { notes } = req.body || {};

  try {
    const [approval] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM discount_approvals WHERE id = ? AND status = ?',
      [aId, 'pending'],
    );
    if (!approval) {
      return res.status(404).json({ success: false, message: 'Pending approval not found' });
    }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE discount_approvals
       SET status = 'approved', reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
       WHERE id = ?`,
      [req.user?.username || 'unknown', notes || null, aId],
    );

    res.json({
      success: true,
      message: 'Discount approved',
      data: { approvalId: aId, quotationId: approval.quotation_id },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /approvals/:id/reject ───────────────────────────────────────
export const rejectDiscount = async (req, res) => {
  const aId = Number(req.params.id);
  if (!Number.isInteger(aId)) {
    return res.status(400).json({ success: false, message: 'Invalid approval id' });
  }

  const { notes } = req.body || {};

  try {
    const [approval] = await promiseQuery(
      req.db.telecaller,
      'SELECT * FROM discount_approvals WHERE id = ? AND status = ?',
      [aId, 'pending'],
    );
    if (!approval) {
      return res.status(404).json({ success: false, message: 'Pending approval not found' });
    }

    await promiseQuery(
      req.db.telecaller,
      `UPDATE discount_approvals
       SET status = 'rejected', reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
       WHERE id = ?`,
      [req.user?.username || 'unknown', notes || null, aId],
    );

    res.json({
      success: true,
      message: 'Discount rejected',
      data: { approvalId: aId, quotationId: approval.quotation_id },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /approvals/pending ──────────────────────────────────────────
export const getPendingApprovals = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT da.*, q.quote_number, q.grand_total, q.customer_name, q.opportunity_doc_entry
       FROM discount_approvals da
       JOIN quotations q ON q.id = da.quotation_id
       WHERE da.status = 'pending'
       ORDER BY da.requested_at ASC`,
    );

    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
