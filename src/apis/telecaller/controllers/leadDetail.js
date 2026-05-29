// GET /api/telecaller/leads/:id
// Aggregates everything the LeadDetailView in the dashboard needs in a
// single round-trip: the extension row, the attempt history, current drip
// state, and recent meetings. Keeps the frontend from juggling 4 requests.
//
// SAP enrichment (Phase 1 — BP Enrichment):
// After loading the extension row, fetches BusinessPartner data from SAP
// (phone, email, city, real name) and merges it into the response.
// Falls back to MySQL values if SAP is unavailable.

import { getBpFromSap } from '../../../utils/sapBpCache.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const getLeadDetail = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }

  try {
    const [extension] = await promiseQuery(
      req.db.telecaller,
      `SELECT * FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
      [oppId],
    );
    if (!extension) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }

    // Fetch SAP BP data in parallel with MySQL queries — non-blocking enrichment
    const [sapBp, [attempts, drip, meetings, whatsapp, quotations]] = await Promise.all([
      getBpFromSap(extension.customer_card_code),
      Promise.all([
      promiseQuery(
        req.db.telecaller,
        `SELECT id, attempt_type, attempt_number, outcome, attempted_by, notes, attempted_at
         FROM lead_attempts WHERE opportunity_doc_entry = ?
         ORDER BY attempted_at DESC LIMIT 50`,
        [oppId],
      ),
      promiseQuery(
        req.db.telecaller,
        `SELECT * FROM drip_sequence_state WHERE opportunity_doc_entry = ? LIMIT 1`,
        [oppId],
      ),
      promiseQuery(
        req.db.telecaller,
        `SELECT * FROM meeting_records WHERE opportunity_doc_entry = ?
         ORDER BY meeting_at DESC LIMIT 20`,
        [oppId],
      ),
      promiseQuery(
        req.db.telecaller,
        `SELECT id, template_name, message_type, sent_at, whatsapp_message_id
         FROM whatsapp_messages WHERE opportunity_doc_entry = ?
         ORDER BY sent_at DESC LIMIT 20`,
        [oppId],
      ),
      promiseQuery(
        req.db.telecaller,
        `SELECT * FROM quotations WHERE opportunity_doc_entry = ? AND is_latest = TRUE
         ORDER BY created_at DESC`,
        [oppId],
      ),
    ]),
    ]);

    res.json({
      success: true,
      data: {
        extension: {
          ...extension,
          // SAP BP enrichment — falls back to MySQL values if SAP unavailable
          customer_name: sapBp?.cardName || extension.customer_name,
          phone:         sapBp?.phone  || null,
          phone2:        sapBp?.phone2 || null,
          email:         sapBp?.email  || null,
          city:          sapBp?.city   || extension.city,
        },
        attempts,
        drip: drip[0] || null,
        meetings,
        whatsapp,
        quotations,
      },
    });
  } catch (err) {
    console.error('getLeadDetail error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
