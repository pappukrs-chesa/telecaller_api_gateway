import crypto from 'crypto';

const HANDOVER_SECRET = process.env.HANDOVER_SHARED_SECRET || '';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => pool.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

const verifySignature = (req) => {
  if (!HANDOVER_SECRET) return true;
  const sig = req.headers['x-signature'];
  if (!sig) return false;
  const expected = crypto.createHmac('sha256', HANDOVER_SECRET).update(JSON.stringify(req.body)).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
};

const toMysqlDate = (val) => {
  if (!val) return null;
  const d = new Date(val);
  if (isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const STAGE_BY_EVENT = {
  quoted: 'quotation_sent',
  won: 'closed_won',
  lost: 'closed_lost',
  returned: 'handed_back',
};

const TITLE_BY_EVENT = {
  visited: 'Sales visited the customer',
  quoted: 'Quotation sent by sales',
  order_created: 'Order created by sales',
  won: 'Deal won',
  lost: 'Deal lost',
  returned: 'Lead returned to you',
  rescheduled: 'Meeting rescheduled by sales',
};

export const salesOutcome = async (req, res) => {
  try {
    if (!verifySignature(req)) return res.status(401).json({ success: false, message: 'Invalid signature' });

    const oppId = Number(req.params.id);
    if (!Number.isInteger(oppId)) return res.status(400).json({ success: false, message: 'Invalid lead id' });

    const { event, notes, lostReason, amount, meetingAt } = req.body || {};
    if (!event || !TITLE_BY_EVENT[event]) return res.status(422).json({ success: false, message: 'valid event required' });

    const db = req.db.telecaller;
    const [lead] = await promiseQuery(
      db,
      'SELECT assigned_to, handoff_from, customer_name FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
      [oppId],
    );
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

    const telecaller = lead.handoff_from || lead.assigned_to;
    const salesRep = lead.assigned_to;

    if (event === 'returned') {
      await promiseQuery(
        db,
        `UPDATE lead_extensions
            SET stage = 'handed_back', assigned_to = ?, handoff_from = ?,
                archive_reason = ?, handed_off_at = NOW()
          WHERE opportunity_doc_entry = ?`,
        [telecaller || 'unknown', salesRep || null, notes || lostReason || 'Returned by sales', oppId],
      );
    } else if (STAGE_BY_EVENT[event]) {
      await promiseQuery(db, 'UPDATE lead_extensions SET stage = ? WHERE opportunity_doc_entry = ?', [STAGE_BY_EVENT[event], oppId]);
    }

    if (event === 'rescheduled' && meetingAt) {
      await promiseQuery(
        db,
        `UPDATE meeting_records SET meeting_at = ?
          WHERE opportunity_doc_entry = ? AND meeting_type = 'physical'
          ORDER BY meeting_at DESC LIMIT 1`,
        [toMysqlDate(meetingAt), oppId],
      ).catch(() => {});
    }

    if (telecaller) {
      let body;
      if (event === 'returned') {
        body = `Lead #${oppId} (${lead.customer_name || ''}) was returned by ${salesRep || 'sales'}${notes || lostReason ? ` — ${notes || lostReason}` : ''}.`;
      } else if (event === 'rescheduled') {
        body = `Lead #${oppId} (${lead.customer_name || ''}): meeting rescheduled by ${salesRep || 'sales'}${meetingAt ? ` to ${toMysqlDate(meetingAt)}` : ''}.`;
      } else {
        body = `Lead #${oppId} (${lead.customer_name || ''}): ${TITLE_BY_EVENT[event]}${amount ? ` (₹${amount})` : ''}${notes ? ` — ${notes}` : ''}.`;
      }
      await promiseQuery(
        db,
        `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, 'sales_outcome', ?, ?, ?)`,
        [telecaller, TITLE_BY_EVENT[event], body, `/leads/${oppId}`],
      ).catch(() => {});
    }

    res.json({ success: true, message: 'Outcome recorded', event, opportunityDocEntry: oppId });
  } catch (err) {
    console.error('salesOutcome error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};
