// SLA Meeting processor — checks physical meeting SLA breaches.
//
// Two SLAs run per physical meeting:
//   1. Meeting Summary upload — 6h after meeting_at
//   2. Quotation creation     — 12h after meeting_at
//
// When a breach is detected:
//   - The corresponding flag is set on meeting_records (sla_summary_breached / sla_quote_breached)
//   - For quotation breach: lead_extensions.crm_locked = TRUE (blocks all CRM actions)
//
// This processor runs as a repeatable BullMQ job (every 2 minutes).
// It scans for meetings that have passed their SLA windows.

const SUMMARY_SLA_HOURS = 6;
const QUOTE_SLA_HOURS = 12;

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processSlaChecks(job) {
  // The processor needs access to the DB pool. It's passed via job.data.db
  // when enqueued from the scheduler, OR we read it from the global app context.
  // Since BullMQ workers can't easily access Express middleware, we use a module-level
  // reference set during app startup.
  const db = globalThis.__telecallerDb;
  if (!db) {
    console.warn('[SLA] No DB pool available — skipping SLA check');
    return;
  }

  try {
    // ── 1. Meeting Summary SLA (6h) ──────────────────────────────────
    // Find physical meetings where:
    //   - meeting_at + 6h < NOW()
    //   - meeting_summary_url IS NULL (not uploaded yet)
    //   - sla_summary_breached = FALSE (not already flagged)
    const summaryBreaches = await promiseQuery(
      db,
      `SELECT id, opportunity_doc_entry
       FROM meeting_records
       WHERE meeting_type = 'physical'
         AND meeting_summary_url IS NULL
         AND sla_summary_breached = FALSE
         AND meeting_at < DATE_SUB(NOW(), INTERVAL ? HOUR)`,
      [SUMMARY_SLA_HOURS],
    );

    for (const row of summaryBreaches) {
      await promiseQuery(
        db,
        'UPDATE meeting_records SET sla_summary_breached = TRUE WHERE id = ?',
        [row.id],
      );
      console.log(`[SLA] Summary SLA breached: meeting ${row.id}, opp ${row.opportunity_doc_entry}`);
      // Create notification for assigned salesperson
      const [ext] = await promiseQuery(db,
        'SELECT assigned_to FROM lead_extensions WHERE opportunity_doc_entry = ?',
        [row.opportunity_doc_entry]);
      if (ext?.assigned_to) {
        await promiseQuery(db,
          `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, 'sla_breach', ?, ?, ?)`,
          [ext.assigned_to,
           `Meeting Summary SLA Breached`,
           `Meeting summary for lead #${row.opportunity_doc_entry} was not uploaded within 6 hours.`,
           `/lead/${row.opportunity_doc_entry}`]);
      }
    }

    // ── 2. Quotation SLA (12h) + CRM Lock ────────────────────────────
    // Find physical meetings where:
    //   - meeting_at + 12h < NOW()
    //   - quotation_id IS NULL (no quote created)
    //   - sla_quote_breached = FALSE (not already flagged)
    const quoteBreaches = await promiseQuery(
      db,
      `SELECT id, opportunity_doc_entry
       FROM meeting_records
       WHERE meeting_type = 'physical'
         AND quotation_id IS NULL
         AND sla_quote_breached = FALSE
         AND meeting_at < DATE_SUB(NOW(), INTERVAL ? HOUR)`,
      [QUOTE_SLA_HOURS],
    );

    for (const row of quoteBreaches) {
      await promiseQuery(
        db,
        'UPDATE meeting_records SET sla_quote_breached = TRUE WHERE id = ?',
        [row.id],
      );
      // Lock the CRM for this lead
      await promiseQuery(
        db,
        `UPDATE lead_extensions
         SET crm_locked = TRUE,
             crm_locked_reason = 'Quotation SLA breached — quote not created within 12h of physical meeting'
         WHERE opportunity_doc_entry = ?`,
        [row.opportunity_doc_entry],
      );
      console.log(`[SLA] Quote SLA breached + CRM locked: meeting ${row.id}, opp ${row.opportunity_doc_entry}`);
      // Notify both assigned person and managers
      const [ext2] = await promiseQuery(db,
        'SELECT assigned_to FROM lead_extensions WHERE opportunity_doc_entry = ?',
        [row.opportunity_doc_entry]);
      if (ext2?.assigned_to) {
        await promiseQuery(db,
          `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, 'sla_breach', ?, ?, ?)`,
          [ext2.assigned_to,
           `Quotation SLA Breached — CRM Locked`,
           `Quotation for lead #${row.opportunity_doc_entry} was not created within 12 hours. CRM actions are locked.`,
           `/lead/${row.opportunity_doc_entry}`]);
      }
    }

    const total = summaryBreaches.length + quoteBreaches.length;
    if (total > 0) {
      console.log(`[SLA] Processed ${summaryBreaches.length} summary + ${quoteBreaches.length} quote breaches`);
    }
  } catch (err) {
    console.error('[SLA] Processor error:', err.message);
    throw err; // let BullMQ handle retry
  }
}
