// Gate middlewares from Track1 spec §8 Day 5 / Day 3.
//
//   phoneVerifiedGate — blocks ALL stage transitions unless phone_verified=true
//   qualificationGate — blocks stage moves unless all 6 qualification fields populated
//   designGate        — validates Zoom meeting form fields
//   crmLockedGate     — blocks ALL CRM actions when quote SLA is breached
//
// All gates assume req.db and req.params.id are populated upstream.

// ── Phone Verification Gate (SOP §1) ────────────────────────────────────
// "Leads cannot move stages without phone verification."
export const phoneVerifiedGate = (req, res, next) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  req.db.telecaller.query(
    'SELECT phone_verified FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
    [oppId],
    (err, rows) => {
      if (err) return res.status(500).json({ success: false, message: 'DB error', error: err.message });
      if (!rows.length) return res.status(404).json({ success: false, message: 'Lead not found' });
      if (!rows[0].phone_verified) {
        return res.status(403).json({
          success: false,
          error: 'phone_not_verified',
          message: 'Phone number must be verified before any stage transition',
        });
      }
      next();
    },
  );
};

// ── Qualification Gate (SOP §2 + §3) ───────────────────────────────────
// All required fields must be present for ANY stage move, not just physical
// meeting. `timeline` is required too (P1.4): the drip track is derived from it,
// so a lead with timeline=NULL would resolve to an undefined track and 422 at
// drip entry — block it at the gate instead.
// Amendment 2 (Theme 3): the gate now enforces the FULL union qualification bar —
// previously it missed purchase_type_class and the route. `first_call_route` is checked
// specially because its default 'pending' is truthy but means "no route decided yet".
const REQUIRED_QUAL_FIELDS = [
  'decision_maker',
  'dentist_type',
  'practice_type',
  'budget_range',
  'funding_method',
  'competitor_evaluated',
  'timeline',
  'purchase_type_class',
];

export const qualificationGate = (req, res, next) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const sql = `SELECT ${REQUIRED_QUAL_FIELDS.join(',')}, first_call_route
               FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`;
  req.db.telecaller.query(sql, [oppId], (err, rows) => {
    if (err) {
      return res.status(500).json({ success: false, message: 'DB error', error: err.message });
    }
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
    const missing = REQUIRED_QUAL_FIELDS.filter((f) => !rows[0][f]);
    // Route is "decided" only when it's set AND not the default 'pending'.
    if (!rows[0].first_call_route || rows[0].first_call_route === 'pending') missing.push('route');
    if (missing.length) {
      return res.status(400).json({
        success: false,
        error: 'qualification_incomplete',
        message: 'Qualification incomplete — all qualification fields (incl. route) required before stage transition',
        missingFields: missing,
      });
    }
    next();
  });
};

// ── CRM Locked Gate (SOP §4B) ──────────────────────────────────────────
// When quotation SLA is breached, ALL CRM actions are blocked.
export const crmLockedGate = (req, res, next) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  req.db.telecaller.query(
    'SELECT crm_locked, crm_locked_reason FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
    [oppId],
    (err, rows) => {
      if (err) return res.status(500).json({ success: false, message: 'DB error', error: err.message });
      if (!rows.length) return res.status(404).json({ success: false, message: 'Lead not found' });
      if (rows[0].crm_locked) {
        return res.status(423).json({
          success: false,
          error: 'quote_overdue_crm_locked',
          message: rows[0].crm_locked_reason || 'CRM actions locked — quotation SLA breached',
        });
      }
      next();
    },
  );
};

// FormData sends booleans as strings — "true"/"false". Use this helper
// instead of plain truthiness so "false" isn't treated as truthy.
const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';

export const designGate = (req, res, next) => {
  const { layout_shared, design_fee_discussed, design_fee_paid, design_fee_declined } =
    req.body || {};
  if (layout_shared === undefined || layout_shared === null) {
    return res.status(422).json({ success: false, message: 'layout_shared is required' });
  }
  if (design_fee_discussed === undefined || design_fee_discussed === null) {
    return res
      .status(422)
      .json({ success: false, message: 'design_fee_discussed is required' });
  }
  // Paid and declined are mutually exclusive — both true at once is invalid.
  // "Neither" (discussed but pending) is allowed — stage stays zoom_meeting_done.
  if (truthy(design_fee_paid) && truthy(design_fee_declined)) {
    return res.status(422).json({
      success: false,
      message: 'design_fee_paid and design_fee_declined cannot both be true',
    });
  }
  next();
};
