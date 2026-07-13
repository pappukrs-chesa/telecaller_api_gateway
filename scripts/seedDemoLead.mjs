// Seed ONE demo telecaller lead directly into MySQL, bypassing SAP.
//
//   npm run seed:lead                 # default demo lead (Dr. Suresh Kumar)
//   node scripts/seedDemoLead.mjs     # same
//
// Why this exists: `POST /api/telecaller/leads` opens a SAP B1 Service Layer
// session to create the BusinessPartner + SalesOpportunity. When SAP is down
// (or you just want a throwaway lead for a UI walkthrough), this inserts a
// fully-renderable lead_extensions row so the lead shows up in the tester's
// Pipeline and can be driven through the whole funnel in the dashboard.
//
// Everything is tagged with TEST_TAG in the customer name so `npm run
// cleanup:leads` (scripts/cleanupDemoLeads.mjs) can find and remove it.
//
// Safe: refuses to run unless the schema name looks like a test/staging DB.

import dotenv from 'dotenv';
dotenv.config();
import mysql from 'mysql2/promise';

const TEST_TAG = process.env.TEST_TAG || '[TELECALLER-TEST]';
const DEMO_PHONE = process.env.DEMO_PHONE || '919108337755';
const OWNER = process.env.SEED_LEAD_OWNER || 'tester';
// A stable doc-entry in a high "test" range so re-running just updates the row
// instead of piling up duplicates (opportunity_doc_entry is UNIQUE).
const OPP = Number(process.env.SEED_LEAD_OPP || 990711);

const dbName = process.env.DB_NAME_TELECALLER;
if (!/staging|test/i.test(dbName)) {
  console.error(`Refusing to run: DB_NAME_TELECALLER (${dbName}) doesn't look like a test schema.`);
  process.exit(1);
}

const lead = {
  opportunity_doc_entry: OPP,
  customer_card_code: null,                       // null → no SAP BP lookup on render
  customer_name: `${TEST_TAG} Dr. Suresh Kumar`,
  phone: DEMO_PHONE,
  whatsapp_number: DEMO_PHONE,
  email: 'demo.suresh@example.com',
  city: 'Bengaluru',
  state: 'Karnataka',
  source: 'Website',
  equipment_interest: 'Dental Chair (Gnatus)',
  purchase_type: 'new_setup',
  assigned_to: OWNER,
  stage: 'new',                                   // lands in Pipeline
  first_call_route: 'pending',
  phone_verified: 0,                              // rep verifies the number first
};

const cols = Object.keys(lead);
const placeholders = cols.map(() => '?').join(', ');
const updates = cols
  .filter((c) => c !== 'opportunity_doc_entry')
  .map((c) => `\`${c}\` = VALUES(\`${c}\`)`)
  .join(', ');

const conn = await mysql.createConnection({
  host: process.env.DB_HOST, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: dbName,
});

await conn.query(
  `INSERT INTO lead_extensions (${cols.map((c) => `\`${c}\``).join(', ')})
   VALUES (${placeholders})
   ON DUPLICATE KEY UPDATE ${updates}`,
  cols.map((c) => lead[c]),
);

const [[row]] = await conn.query(
  'SELECT id, opportunity_doc_entry, customer_name, phone, stage, assigned_to, phone_verified FROM lead_extensions WHERE opportunity_doc_entry = ?',
  [OPP],
);
await conn.end();

console.log('✅ seeded demo lead:');
console.log(`   id=${row.id}  opp=${row.opportunity_doc_entry}  "${row.customer_name}"`);
console.log(`   phone=${row.phone}  stage=${row.stage}  owner=${row.assigned_to}  phone_verified=${row.phone_verified}`);
console.log('\n   → Refresh the dashboard Pipeline (logged in as tester) to see it.');
console.log('   → Remove later with:  npm run cleanup:leads');
