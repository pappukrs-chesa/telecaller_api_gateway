// Gate middlewares from Track1 spec §8 Day 5 / Day 3.
//
//   qualificationGate — blocks /physical-meeting/schedule unless the lead has
//     all 6 fields from full-qualify present in lead_extensions.
//
//   designGate — validates that the Zoom meeting form carries the required
//     designer-participation fields before insert.
//
// Both gates assume req.db and req.params.id are populated upstream.

const REQUIRED_FULL_QUAL_FIELDS = [
  'decision_maker',
  'dentist_type',
  'practice_type',
  'budget_range',
  'funding_method',
];

export const qualificationGate = (req, res, next) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const sql = `SELECT ${REQUIRED_FULL_QUAL_FIELDS.join(',')}
               FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`;
  req.db.telecaller.query(sql, [oppId], (err, rows) => {
    if (err) {
      return res.status(500).json({ success: false, message: 'DB error', error: err.message });
    }
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }
    const missing = REQUIRED_FULL_QUAL_FIELDS.filter((f) => !rows[0][f]);
    if (missing.length) {
      return res.status(422).json({
        success: false,
        message: 'Full qualification incomplete — physical meeting blocked',
        missingFields: missing,
      });
    }
    next();
  });
};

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
  // Exactly one fee outcome should be set when fee was discussed.
  if (design_fee_discussed) {
    const outcomes = [design_fee_paid, design_fee_declined].filter(Boolean).length;
    if (outcomes !== 1) {
      return res.status(422).json({
        success: false,
        message:
          'When design fee is discussed, exactly one of design_fee_paid or design_fee_declined must be true',
      });
    }
  }
  next();
};
