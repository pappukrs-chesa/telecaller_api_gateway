import { getBpFromSap } from '../../../utils/sapBpCache.js';
import { projectClosure } from './drip.js';
import * as sapOpportunity from '../../../services/sapOpportunity.js';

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

    const needsSapEnrichment = !(extension.phone && extension.city);

    const [sapBp, sapOpp, [attempts, drip, meetings, whatsapp, quotations, inbound, firstContact]] = await Promise.all([
      needsSapEnrichment ? getBpFromSap(extension.customer_card_code) : Promise.resolve(null),
      sapOpportunity.read(oppId).catch((err) => {
        console.warn(`[lead-detail] live SAP read failed for opp ${oppId} (using cache):`, err.reason || err.message);
        return null;
      }),
      Promise.all([
      promiseQuery(
        req.db.telecaller,
        `SELECT id, attempt_type, attempt_number, outcome, not_interested_reason, attempted_by, notes, attempted_at, edited_at
         FROM lead_attempts WHERE opportunity_doc_entry = ? AND superseded_at IS NULL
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
        `SELECT id, template_name, message_type, sent_at, delivered_at, read_at, whatsapp_message_id, payload
         FROM whatsapp_messages WHERE opportunity_doc_entry = ?
         ORDER BY sent_at DESC LIMIT 50`,
        [oppId],
      ),
      promiseQuery(
        req.db.telecaller,
        `SELECT * FROM quotations WHERE opportunity_doc_entry = ? AND is_latest = TRUE
         ORDER BY created_at DESC`,
        [oppId],
      ),

      promiseQuery(
        req.db.telecaller,
        `SELECT id, intent, body, received_at FROM whatsapp_inbound
         WHERE opportunity_doc_entry = ? ORDER BY received_at DESC LIMIT 20`,
        [oppId],
      ),
      promiseQuery(
        req.db.telecaller,
        `SELECT current_touch_index, call_attempts_used, status
         FROM first_contact_state WHERE opportunity_doc_entry = ? LIMIT 1`,
        [oppId],
      ),
    ]),
    ]);

    const dripRow = drip[0] || null;
    const dripWithProjection = dripRow
      ? {
          ...dripRow,
          projection: dripRow.status === 'active'
            ? projectClosure(dripRow.track, dripRow.started_at, dripRow.current_message_index, dripRow.next_message_at)
            : null,
        }
      : null;

    res.json({
      success: true,
      data: {
        extension: {
          ...extension,

          customer_name: extension.customer_name || sapBp?.cardName || null,
          phone:         extension.phone           || sapBp?.phone  || null,
          phone2:        extension.whatsapp_number  || sapBp?.phone2 || null,
          email:         extension.email            || sapBp?.email  || null,
          city:          extension.city             || sapBp?.city   || null,

          stage:                  sapOpp?.stage                ?? extension.stage,
          predicted_closing_date: sapOpp?.predictedClosingDate ?? extension.predicted_closing_date,
          closing_percentage:     sapOpp?.closingPercentage    ?? null,
        },

        sapLive: !!sapOpp,
        attempts,
        drip: dripWithProjection,
        meetings,
        whatsapp,
        quotations,
        inbound,
        firstContact: firstContact[0] || null,
      },
    });
  } catch (err) {
    console.error('getLeadDetail error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
