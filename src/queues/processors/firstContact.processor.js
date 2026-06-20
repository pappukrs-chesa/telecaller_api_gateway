// First-contact worker (P2.4). Repeatable (every 5 min). Advances each active
// FIRST CONTACT campaign whose next touch is due: materialises the touch (call →
// a call_nudge on the rep's worklist; whatsapp → a deferred creative) and
// schedules the next, per the 6-touch / 12-day cadence in firstContact.js.
//
// It only SCHEDULES. The campaign ends elsewhere: reach-cancel (a contact, P2.5)
// or the 4-call exhaustion check on disposition (P2.7). With no active campaigns
// (first-contact seeding is flag-gated and off by default) this no-ops.

import { databases } from '../../middleware/mysqlMiddleware.js';
import { withTransaction } from '../../utils/withTransaction.js';
import { materializeAndAdvance } from '../../apis/telecaller/controllers/firstContact.js';

const pool = databases.telecaller;

const promiseQuery = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processFirstContact(job) {
  const dueRows = await promiseQuery(
    `SELECT f.opportunity_doc_entry, f.current_touch_index, f.last_slot, f.next_touch_at,
            le.assigned_to
       FROM first_contact_state f
       JOIN lead_extensions le ON le.opportunity_doc_entry = f.opportunity_doc_entry
      WHERE f.status = 'active'
        AND f.next_touch_at IS NOT NULL
        AND f.next_touch_at <= NOW()
        AND le.dormant_since IS NULL
      ORDER BY f.next_touch_at ASC
      LIMIT 50`,
  );

  if (!dueRows.length) return { processed: 0 };

  let scheduled = 0;
  for (const row of dueRows) {
    try {
      const result = await withTransaction(pool, (tx) =>
        materializeAndAdvance(tx, {
          oppId: row.opportunity_doc_entry,
          currentIndex: row.current_touch_index,
          dueAt: row.next_touch_at,
          assignedTo: row.assigned_to,
          lastSlot: row.last_slot,
        }),
      );
      if (result.action === 'call_scheduled' || result.action === 'creative') scheduled++;
    } catch (err) {
      console.error(`[first-contact] step failed for lead ${row.opportunity_doc_entry}:`, err.message);
    }
  }

  console.log(`[first-contact] Processed ${dueRows.length} due, ${scheduled} touches materialised`);
  return { processed: dueRows.length, scheduled };
}
