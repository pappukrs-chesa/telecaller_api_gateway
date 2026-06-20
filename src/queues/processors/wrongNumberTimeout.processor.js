// Wrong-number timeout scanner (P5.6). Daily. A 'wrong_number' disposition starts
// a 7-day alt-channel recovery clock (wrong_number_at). If the number isn't
// recovered in that window, the lead is archived (flowchart: wn_d "no → Archived")
// and any pending call_nudges are swept.

import { databases } from '../../middleware/mysqlMiddleware.js';
import { pushStageToSap } from '../../utils/sapStageSync.js';

const pool = databases.telecaller;
const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processWrongNumberTimeout(job) {
  const due = await query(
    `SELECT opportunity_doc_entry FROM lead_extensions
      WHERE wrong_number_at IS NOT NULL
        AND wrong_number_at < DATE_SUB(NOW(), INTERVAL 7 DAY)
        AND dormant_since IS NULL
      LIMIT 200`,
  );
  let archived = 0;
  for (const row of due) {
    const oppId = row.opportunity_doc_entry;
    await query(
      `UPDATE lead_extensions
          SET stage = 'archived', dormant_since = NOW(),
              archive_reason = 'Wrong number — not recovered within 7 days', wrong_number_at = NULL
        WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    await query(`UPDATE call_nudges SET status = 'cancelled' WHERE opportunity_doc_entry = ? AND status = 'pending'`, [oppId]);
    pushStageToSap(oppId, 'archived');
    archived++;
  }
  if (archived) console.log(`[wrong-number-timeout] archived ${archived} unrecovered wrong-number lead(s)`);
  return { processed: due.length, archived };
}
