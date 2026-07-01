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

    // Only reach out to SAP when MySQL is missing the contact basics. New leads
    // persist phone/city locally (see createLead), so the common path skips the
    // slow live BP fetch entirely and the page loads instantly. Legacy leads
    // with no local contact still get best-effort SAP enrichment.
    const needsSapEnrichment = !(extension.phone && extension.city);
    // Amendment 2 (decision #1): stage + predicted-close are SAP-native — read them
    // LIVE so the dashboard never shows a stale stage. Decision #6: on a SAP outage we
    // fall back to the MySQL last-known cache (catch → null) so the lead stays viewable.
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
      // P6.6 — classified inbound WhatsApp replies. P6.7 — first-contact campaign state.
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

    // Issue 4 — attach the projected nurture completion + current stage so the
    // Drip tab can show the predicted closure and the full end-to-end sequence.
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
          // MySQL-first: show what the telecaller captured at intake; only fall
          // back to live SAP BP values when the local column is empty (legacy
          // leads created before contact persistence).
          customer_name: extension.customer_name || sapBp?.cardName || null,
          phone:         extension.phone           || sapBp?.phone  || null,
          phone2:        extension.whatsapp_number  || sapBp?.phone2 || null,
          email:         extension.email            || sapBp?.email  || null,
          city:          extension.city             || sapBp?.city   || null,
          // SAP-native, live-read (decision #1). When the live read succeeds these
          // win over the MySQL cache; on outage we keep the cached column values.
          stage:                  sapOpp?.stage                ?? extension.stage,
          predicted_closing_date: sapOpp?.predictedClosingDate ?? extension.predicted_closing_date,
          closing_percentage:     sapOpp?.closingPercentage    ?? null,
        },
        // Tells the FE whether the SAP-native fields above are live or last-known cache.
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
