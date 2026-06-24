// BullMQ processor: daily SAP → MySQL lead ingest (Phase 4).
//
// Runs once daily (06:00). For each telecaller with a sap_employee_id,
// fetches their open SalesOpportunities from SAP and inserts any that
// are not already in lead_extensions.
//
// Safety checks (S4.4):
//   - Skip opportunities with SalesProbability = 0 or 100 (already closed)
//   - Skip opportunity_doc_entry already present in lead_extensions (idempotent)
//   - Skip if sap_employee_id is null (employee not yet mapped)
//
// After ingest, lead sits at stage='new' and appears in the telecaller's
// pipeline queue for the first call attempt.
//
// Amendment 2 (decision #1): this is DISCOVERY-ONLY. It INSERTs skeleton rows for
// newly-found opportunities and NEVER updates an existing lead's stage/probability —
// stage is SAP-native and read live (see services/sapOpportunity.js). The stage='new'
// written here is only the initial seed of the MySQL last-known cache, not an
// authoritative sync. Do not add an UPDATE-stage path here.

import { databases } from '../../middleware/mysqlMiddleware.js';
import { sapRequest } from '../../utils/SapLogin.js';
import { getBpBatch } from '../../utils/sapBpCache.js';
import { TELECALLER_SAP_DB } from '../../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

// Shared, correctly-configured pool (the previous own-pool used DB_PASS/localhost
// and failed to connect at runtime, silently disabling the daily SAP ingest).
const pool = databases.telecaller;

const query = (sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export default async function processSapIngest(job) {
  if (!BASE_URL) {
    console.warn('[sap-ingest] BASE_URL not set — skipping ingest');
    return { skipped: true, reason: 'BASE_URL not configured' };
  }

  // 1. Load all telecallers that have a sap_employee_id mapped
  const telecallers = await query(
    `SELECT username, sap_employee_id
     FROM login
     WHERE active = 1
       AND role = 'telecaller'
       AND sap_employee_id IS NOT NULL`,
  );

  if (telecallers.length === 0) {
    console.log('[sap-ingest] No telecallers with sap_employee_id mapped — nothing to ingest');
    return { ingested: 0, skipped: 0 };
  }

  // 2. Load all existing opportunity_doc_entry values once — used for fast dedup
  const existingRows = await query(
    'SELECT opportunity_doc_entry FROM lead_extensions',
  );
  const existingIds = new Set(existingRows.map((r) => r.opportunity_doc_entry));

  let totalIngested = 0;
  let totalSkipped  = 0;

  for (const { username, sap_employee_id: empId } of telecallers) {
    try {
      // 3. Fetch open opportunities assigned to this employee from SAP
      const filter = encodeURIComponent(
        `DataOwnershipfield eq ${empId} and Status eq 'O'`,
      );
      const resp = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'get',
        url: `${BASE_URL}/SalesOpportunities?$filter=${filter}&$select=DocEntry,CardCode,SalesProbability`,
      });

      const opportunities = resp.data?.value || [];
      if (opportunities.length === 0) continue;

      // 4. Filter: exclude closed (probability 0/100) + already ingested
      const toIngest = opportunities.filter((opp) => {
        const prob = opp.SalesProbability ?? -1;
        if (prob === 0 || prob === 100) { totalSkipped++; return false; }
        if (existingIds.has(opp.DocEntry)) { totalSkipped++; return false; }
        return true;
      });

      if (toIngest.length === 0) continue;

      // 5. Batch-fetch BP names (NodeCache deduplicates cross-employee)
      const cardCodes = toIngest.map((o) => o.CardCode).filter(Boolean);
      const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

      // 6. Insert each new opportunity into lead_extensions
      for (const opp of toIngest) {
        const bp = bpMap.get(opp.CardCode);
        const customerName = bp?.cardName || null;

        await query(
          `INSERT INTO lead_extensions
             (opportunity_doc_entry, customer_card_code, customer_name,
              assigned_to, stage, first_call_route)
           VALUES (?, ?, ?, ?, 'new', 'pending')`,
          [opp.DocEntry, opp.CardCode || null, customerName, username],
        );

        // Mark as known so subsequent telecallers in this run don't re-insert
        existingIds.add(opp.DocEntry);
        totalIngested++;
      }

      console.log(`[sap-ingest] ${username}: ingested ${toIngest.length} new leads`);
    } catch (err) {
      // Per-employee failures are non-fatal — log and continue to next employee
      console.warn(
        `[sap-ingest] Failed for employee ${empId} (${username}):`,
        err.response?.data?.error?.message?.value || err.message,
      );
    }
  }

  console.log(`[sap-ingest] Done — ingested: ${totalIngested}, skipped: ${totalSkipped}`);
  return { ingested: totalIngested, skipped: totalSkipped };
}
