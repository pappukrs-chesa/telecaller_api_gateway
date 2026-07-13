import { databases } from '../../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;
const query = (sql, params = []) =>
  new Promise((resolve, reject) => pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

const THRESHOLD_HOURS = Number(process.env.NEGLECT_THRESHOLD_HOURS) || 24;
const MAX_AGE_DAYS = Number(process.env.NEGLECT_MAX_AGE_DAYS) || 7;
const SCAN_LIMIT = 500;

const getManagers = async () =>
  (await query("SELECT username FROM login WHERE role IN ('manager','admin') AND active = 1")).map((r) => r.username);

export default async function processNeglectScan(job) {
  try {

    const neglected = await query(
      `SELECT le.opportunity_doc_entry AS id, le.customer_name, le.assigned_to, le.created_at
         FROM lead_extensions le
        WHERE le.created_at < DATE_SUB(NOW(), INTERVAL ? HOUR)
          AND le.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
          AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived','handed_back','sales_handover')
          AND le.dormant_since IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM lead_attempts la WHERE la.opportunity_doc_entry = le.opportunity_doc_entry
          )
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.type = 'new_lead_neglected' AND n.link = CONCAT('/leads/', le.opportunity_doc_entry)
          )
        ORDER BY le.created_at ASC
        LIMIT ?`,
      [THRESHOLD_HOURS, MAX_AGE_DAYS, SCAN_LIMIT],
    );

    if (!neglected.length) {
      console.log('[neglect-scanner] no newly-neglected leads');
      return { neglected: 0, notified: 0 };
    }

    const managers = await getManagers();
    let notified = 0;
    for (const lead of neglected) {
      const link = `/leads/${lead.id}`;
      const label = lead.customer_name || `Lead #${lead.id}`;
      const ageH = Math.round((Date.now() - new Date(lead.created_at).getTime()) / 3_600_000);
      const title = `New lead untouched (${ageH}h)`;
      const body = `${label} was created ${ageH}h ago with no logged activity. Make first contact now.`;

      const recipients = new Set([...(lead.assigned_to ? [lead.assigned_to] : []), ...managers]);
      for (const recipient of recipients) {
        await query(
          `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, 'new_lead_neglected', ?, ?, ?)`,
          [recipient, title, body, link],
        );
      }
      notified++;
    }

    console.log(`[neglect-scanner] ${neglected.length} newly-neglected lead(s); notified ${notified}`);
    return { neglected: neglected.length, notified, leads: neglected.map((l) => l.id) };
  } catch (err) {
    console.error('[neglect-scanner] Error:', err.message);
    throw err;
  }
}
