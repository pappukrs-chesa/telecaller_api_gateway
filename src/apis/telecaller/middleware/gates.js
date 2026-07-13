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

  if (truthy(design_fee_paid) && truthy(design_fee_declined)) {
    return res.status(422).json({
      success: false,
      message: 'design_fee_paid and design_fee_declined cannot both be true',
    });
  }
  next();
};
