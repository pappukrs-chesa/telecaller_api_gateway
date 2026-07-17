const SUMMARY_SLA_HOURS = 6;
const QUOTE_SLA_HOURS = 12;
const QUOTE_SLA_LOCK = String(process.env.QUOTE_SLA_LOCK || 'false').toLowerCase() === 'true';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processSlaChecks(job) {

  const db = globalThis.__telecallerDb;
  if (!db) {
    console.warn('[SLA] No DB pool available — skipping SLA check');
    return;
  }

  try {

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

      if (QUOTE_SLA_LOCK) {
        await promiseQuery(
          db,
          `UPDATE lead_extensions
           SET crm_locked = TRUE,
               crm_locked_reason = 'Quotation SLA breached — quote not created within 12h of physical meeting'
           WHERE opportunity_doc_entry = ?`,
          [row.opportunity_doc_entry],
        );
      }
      console.log(`[SLA] Quote SLA breached: meeting ${row.id}, opp ${row.opportunity_doc_entry}${QUOTE_SLA_LOCK ? ' + CRM locked' : ' (reminder only)'}`);

      const [ext2] = await promiseQuery(db,
        'SELECT assigned_to FROM lead_extensions WHERE opportunity_doc_entry = ?',
        [row.opportunity_doc_entry]);
      if (ext2?.assigned_to) {
        const title = QUOTE_SLA_LOCK ? 'Quotation SLA Breached — CRM Locked' : 'Quotation still pending';
        const body = QUOTE_SLA_LOCK
          ? `Quotation for lead #${row.opportunity_doc_entry} was not created within 12 hours. CRM actions are locked.`
          : `Reminder: the quotation for lead #${row.opportunity_doc_entry} is still pending after the physical meeting. Please send it when you're able.`;
        await promiseQuery(db,
          `INSERT INTO notifications (recipient, type, title, body, link) VALUES (?, 'sla_breach', ?, ?, ?)`,
          [ext2.assigned_to, title, body, `/lead/${row.opportunity_doc_entry}`]);
      }
    }

    const total = summaryBreaches.length + quoteBreaches.length;
    if (total > 0) {
      console.log(`[SLA] Processed ${summaryBreaches.length} summary + ${quoteBreaches.length} quote breaches`);
    }
  } catch (err) {
    console.error('[SLA] Processor error:', err.message);
    throw err;
  }
}
