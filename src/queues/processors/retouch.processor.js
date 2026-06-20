// 24-month re-touch scanner (P5.4). Daily. An 'already purchased' lead is parked
// with reactivate_by = +24 months (routeOutcome.scheduleReTouch). When that date
// comes due, clear the parked state and re-seed FIRST CONTACT (flowchart:
// already-purchased → 24-month re-touch → FIRST CONTACT). Targets the re-touch
// marker so it never collides with the six-month reactivation reminder scanner.

import { databases } from '../../middleware/mysqlMiddleware.js';
import { withTransaction } from '../../utils/withTransaction.js';
import { reseedFirstContact } from '../../apis/telecaller/controllers/firstContact.js';

const FIRST_CONTACT_AUTOMATION = process.env.FIRST_CONTACT_AUTOMATION === 'true';
const pool = databases.telecaller;
const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processRetouch(job) {
  const due = await query(
    `SELECT opportunity_doc_entry FROM lead_extensions
      WHERE reactivate_by IS NOT NULL AND reactivate_by <= CURDATE()
        AND archive_reason LIKE '%24-month re-touch%'
      LIMIT 200`,
  );
  let reseeded = 0;
  for (const row of due) {
    const oppId = row.opportunity_doc_entry;
    await query(
      `UPDATE lead_extensions
          SET dormant_since = NULL, archive_reason = NULL, reactivate_by = NULL,
              reactivation_flag = FALSE, stage = 'new'
        WHERE opportunity_doc_entry = ?`,
      [oppId],
    );
    if (FIRST_CONTACT_AUTOMATION) {
      await withTransaction(pool, (tx) => reseedFirstContact(tx, oppId))
        .catch((e) => console.warn('[retouch] reseed skipped:', e.message));
    }
    reseeded++;
  }
  if (reseeded) console.log(`[retouch] re-seeded ${reseeded} 24-month re-touch lead(s)`);
  return { processed: due.length, reseeded };
}
