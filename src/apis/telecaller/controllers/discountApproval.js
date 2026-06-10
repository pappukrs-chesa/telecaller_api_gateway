// Discount approval workflow — Phase 6 (SOP Section 7).
//
// Endpoints:
//   GET  /config/discount-limit              — current threshold
//   GET  /quotations/:id/approval-status     — approval status for a quotation
//   POST /quotations/:id/request-approval    — request manager approval (notifies managers)
//   PUT  /approvals/:id/approve              — manager approves (notifies requester)
//   PUT  /approvals/:id/reject               — manager rejects (notifies requester)
//   GET  /approvals/pending                  — all pending (manager view)

import { notificationQueue, safeAdd } from '../../../queues/index.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// Fetch all manager/admin usernames to notify
async function getManagerUsernames(db) {
  const rows = await promiseQuery(
    db,
    `SELECT username FROM login WHERE role IN ('manager', 'admin') AND active = 1`,
  );
  return rows.map(r => r.username);
}

const DISCOUNT_THRESHOLD = parseFloat(process.env.DISCOUNT_LIMIT_PCT || process.env.DISCOUNT_THRESHOLD_PCT || '15');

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

    // Block a duplicate request when one is already pending OR already approved
    // for this quotation (a rejected one may be re-requested after revision).
    const [existing] = await promiseQuery(
      req.db.telecaller,
      "SELECT id, status FROM discount_approvals WHERE quotation_id = ? AND status IN ('pending','approved') ORDER BY requested_at DESC LIMIT 1",
      [qId],
    );
    if (existing) {
      return res.status(409).json({
        success: false,
        message: existing.status === 'approved'
          ? 'This quotation already has an approved discount'
          : 'Approval already pending for this quotation',
      });
    }

    const requestedBy = req.user?.username || 'unknown';
    const result = await promiseQuery(
      req.db.telecaller,
      `INSERT INTO discount_approvals
         (quotation_id, discount_pct, threshold_pct, requested_by)
       VALUES (?, ?, ?, ?)`,
      [qId, discountPct, DISCOUNT_THRESHOLD, requestedBy],
    );

    // Notify all managers/admins about the pending approval (non-blocking)
    getManagerUsernames(req.db.telecaller)
      .then(managers =>
        Promise.all(
          managers.map(mgr =>
            safeAdd(notificationQueue, 'discount-approval-request', {
              recipient: mgr,
              type: 'discount_approval_request',
              title: `Discount approval requested — ${discountPct}%`,
              body: `${requestedBy} is requesting a ${discountPct}% discount on quotation #${qId}, which exceeds the ${DISCOUNT_THRESHOLD}% threshold.`,
              link: `/approvals/${result.insertId}`,
            }),
          ),
        ),
      )
      .catch(err => console.warn('[discount-approval] Manager notify failed:', err.message));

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

    const reviewedBy = req.user?.username || 'unknown';
    await promiseQuery(
      req.db.telecaller,
      `UPDATE discount_approvals
       SET status = 'approved', reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
       WHERE id = ?`,
      [reviewedBy, notes || null, aId],
    );

    // Notify the requester that their discount was approved (non-blocking)
    safeAdd(notificationQueue, 'discount-approved', {
      recipient: approval.requested_by,
      type: 'discount_approved',
      title: `Discount approved — ${approval.discount_pct}%`,
      body: `${reviewedBy} approved your ${approval.discount_pct}% discount request. You can now send quotation #${approval.quotation_id}.${notes ? ` Note: ${notes}` : ''}`,
      link: `/leads/quotation/${approval.quotation_id}`,
    }).catch(err => console.warn('[discount-approval] Requester notify (approve) failed:', err.message));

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

    const reviewedBy = req.user?.username || 'unknown';
    await promiseQuery(
      req.db.telecaller,
      `UPDATE discount_approvals
       SET status = 'rejected', reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
       WHERE id = ?`,
      [reviewedBy, notes || null, aId],
    );

    // Notify the requester that their discount was rejected (non-blocking)
    safeAdd(notificationQueue, 'discount-rejected', {
      recipient: approval.requested_by,
      type: 'discount_rejected',
      title: `Discount rejected — ${approval.discount_pct}%`,
      body: `${reviewedBy} rejected your ${approval.discount_pct}% discount request for quotation #${approval.quotation_id}.${notes ? ` Reason: ${notes}` : ' Please revise the discount and resubmit.'}`,
      link: `/leads/quotation/${approval.quotation_id}`,
    }).catch(err => console.warn('[discount-approval] Requester notify (reject) failed:', err.message));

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
