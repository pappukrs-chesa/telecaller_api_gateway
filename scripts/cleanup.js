// Post-test cleanup. Run after a round of staging tests:
//
//   npm run cleanup
//
// What it does:
//   1. MySQL — truncates every telecaller table in DB_NAME_TELECALLER.
//      (Safe: that schema only ever holds telecaller data.)
//   2. SAP — lists every BP + SalesOpportunity created by this gateway
//      whose Remarks/Notes contain the TEST_TAG. It does NOT auto-delete
//      SAP rows — Service Layer DELETE on these object types is restricted
//      in practice, and we'd rather you eyeball the list and remove via
//      the SAP B1 UI / DI API than risk a wrong wipe.
//
// Refuses to run unless TEST_MODE=true to avoid touching real data.

import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import https from 'https';
import axios from 'axios';

const TEST_MODE = process.env.TEST_MODE === 'true';
const TEST_TAG = process.env.TEST_TAG || '[TELECALLER-TEST]';
const BASE_URL = process.env.BASE_URL;

if (!TEST_MODE) {
  console.error('Refusing to run: TEST_MODE is not true. Set TEST_MODE=true in .env.');
  process.exit(1);
}

const dbName = process.env.DB_NAME_TELECALLER;
if (!/staging|test/i.test(dbName)) {
  console.error(`Refusing to run: DB_NAME_TELECALLER (${dbName}) doesn't look like a test schema.`);
  console.error('Cleanup expects "_staging" or "_test" in the schema name as a safety net.');
  process.exit(1);
}

async function wipeMysql() {
  console.log(`\n── MySQL: wiping ${dbName} ──`);
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: dbName,
    multipleStatements: true,
  });
  const tables = [
    'whatsapp_messages',
    'drip_sequence_state',
    'lead_attempts',
    'meeting_records',
    'lead_extensions',
  ];
  await conn.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of tables) {
    try {
      await conn.query(`TRUNCATE TABLE \`${t}\``);
      console.log(`  truncated ${t}`);
    } catch (e) {
      console.log(`  skipped ${t} (${e.code || e.message})`);
    }
  }
  await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  await conn.end();
}

async function listSapTestRows() {
  console.log('\n── SAP (Ashva live): listing test-tagged rows ──');
  console.log('(These are NOT auto-deleted. Open SAP B1 and remove them manually.)');

  const httpsAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

  // 1. Login.
  const loginResp = await axios.post(
    `${BASE_URL}/Login`,
    {
      CompanyDB: 'ASHVA_LIVE',
      UserName: process.env.SAPUSERNAME || 'manager',
      Password: process.env.SAPPASSWORD || 'Ikyam@321',
    },
    { headers: { 'Content-Type': 'application/json' }, httpsAgent, timeout: 15000 },
  );
  const sid = loginResp.data?.SessionId;
  if (!sid) throw new Error('SAP login failed');
  const cookie = `B1SESSION=${sid}; ROUTEID=.node3`;

  // 2. BPs with [TELECALLER-TEST] in CardName.
  // SAP B1 OData supports contains() through `substringof` in some versions
  // and `contains()` in others — we use startswith on CardName since we
  // prepend the tag.
  const bpFilter = encodeURIComponent(`startswith(CardName,'${TEST_TAG}')`);
  const bpResp = await axios.get(
    `${BASE_URL}/BusinessPartners?$filter=${bpFilter}&$select=CardCode,CardName,Cellular,CreateDate`,
    { headers: { Cookie: cookie, Prefer: 'odata.maxpagesize=500' }, httpsAgent, timeout: 30000 },
  );
  const bps = bpResp.data?.value || [];
  console.log(`\n  BusinessPartners tagged ${TEST_TAG}: ${bps.length}`);
  bps.forEach((bp) => {
    console.log(`    ${bp.CardCode}  ${bp.CardName}  (${bp.Cellular || '-'})`);
  });

  // 3. Sales opportunities tagged in Remarks.
  // SAP doesn't support contains() on Remarks on every build — fall back to
  // startswith on Remarks (we prepend the tag at the start).
  const oppFilter = encodeURIComponent(`startswith(Remarks,'${TEST_TAG}')`);
  const oppResp = await axios.get(
    `${BASE_URL}/SalesOpportunities?$filter=${oppFilter}&$select=DocEntry,SequentialNo,CardCode,CardName,StartDate`,
    { headers: { Cookie: cookie, Prefer: 'odata.maxpagesize=500' }, httpsAgent, timeout: 30000 },
  );
  const opps = oppResp.data?.value || [];
  console.log(`\n  SalesOpportunities tagged ${TEST_TAG}: ${opps.length}`);
  opps.forEach((o) => {
    console.log(`    DocEntry=${o.DocEntry}  SeqNo=${o.SequentialNo}  CardCode=${o.CardCode}  ${o.CardName}`);
  });

  console.log('\n  To clean these from SAP:');
  console.log('    1. Open SAP B1 → Sales Opportunities → filter by Remarks contains ' + TEST_TAG);
  console.log('       Right-click each → Cancel (SAP B1 does not allow hard delete of Opps).');
  console.log('    2. Open SAP B1 → Business Partners → filter by Name contains ' + TEST_TAG);
  console.log('       Right-click each → Remove (only works if no posted documents reference them;');
  console.log('       otherwise mark as inactive).');

  return { bps: bps.length, opps: opps.length };
}

async function main() {
  await wipeMysql();
  const sap = await listSapTestRows();
  console.log('\n── Done ──');
  console.log(`MySQL schema ${dbName}: wiped`);
  console.log(`SAP rows to remove manually: ${sap.bps} BPs, ${sap.opps} Opps`);
}

main().catch((err) => {
  console.error('cleanup failed:', err.response?.data || err.message);
  process.exit(1);
});
