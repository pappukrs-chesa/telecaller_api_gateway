import { databases } from '../../middleware/mysqlMiddleware.js';
import { sapRequest } from '../../utils/SapLogin.js';
import { getBpBatch } from '../../utils/sapBpCache.js';
import { TELECALLER_SAP_DB } from '../../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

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

  const existingRows = await query(
    'SELECT opportunity_doc_entry FROM lead_extensions',
  );
  const existingIds = new Set(existingRows.map((r) => r.opportunity_doc_entry));

  let totalIngested = 0;
  let totalSkipped  = 0;

  for (const { username, sap_employee_id: empId } of telecallers) {
    try {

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

      const toIngest = opportunities.filter((opp) => {
        const prob = opp.SalesProbability ?? -1;
        if (prob === 0 || prob === 100) { totalSkipped++; return false; }
        if (existingIds.has(opp.DocEntry)) { totalSkipped++; return false; }
        return true;
      });

      if (toIngest.length === 0) continue;

      const cardCodes = toIngest.map((o) => o.CardCode).filter(Boolean);
      const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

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

        existingIds.add(opp.DocEntry);
        totalIngested++;
      }

      console.log(`[sap-ingest] ${username}: ingested ${toIngest.length} new leads`);
    } catch (err) {

      console.warn(
        `[sap-ingest] Failed for employee ${empId} (${username}):`,
        err.response?.data?.error?.message?.value || err.message,
      );
    }
  }

  console.log(`[sap-ingest] Done — ingested: ${totalIngested}, skipped: ${totalSkipped}`);
  return { ingested: totalIngested, skipped: totalSkipped };
}
