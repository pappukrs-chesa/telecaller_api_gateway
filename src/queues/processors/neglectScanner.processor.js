// BullMQ processor: 24-hour NEGLECT scanner (Amendment 2, Theme 6 — NEW).
//
// A pointed, fast alert for BRAND-NEW leads that have had ZERO activity — distinct from
// the >14-day idle scanner (which is about post-quotation stalls). If a lead has no
// entries beyond the initial lead row (no logged call attempt) within NEGLECT_THRESHOLD_HOURS
// (default 24) of creation, the assigned rep — and managers, for visibility — get a red
// "neglected new lead" notification.
//
// Decision #1: this is CRM-only (no SAP). Decision #4: threshold = 24h.
//
// Flood guard: only leads created within the last NEGLECT_MAX_AGE_DAYS (default 7) days
// are considered, so a one-time bulk SAP ingest of back-dated opportunities can't light
// up thousands of rows on first run (older untouched leads are the idle/orphan scanners'
// job). Idempotent: one notification per lead (matched by link) — it never re-alarms, and
// the lead naturally drops out the moment the rep logs any attempt (NOT EXISTS clears it).

import { databases } from '../../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;
const query = (sql, params = []) =>
  new Promise((resolve, reject) => pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

const THRESHOLD_HOURS = Number(process.env.NEGLECT_THRESHOLD_HOURS) || 24;
const MAX_AGE_DAYS = Number(process.env.NEGLECT_MAX_AGE_DAYS) || 7;
const SCAN_LIMIT = 500; // hard cap per run — defensive against an ingest spike.

const getManagers = async () =>
  (await query("SELECT username FROM login WHERE role IN ('manager','admin') AND active = 1")).map((r) => r.username);

export default async function processNeglectScan(job) {
  try {
    // Brand-new, untouched leads: created between (now - MAX_AGE_DAYS) and (now - THRESHOLD_HOURS),
    // not terminal/dormant, with NO call attempt logged yet.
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

      // Notify the assigned rep first; escalate to managers for visibility.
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
