import dotenv from 'dotenv';
dotenv.config();
import mysql from 'mysql2/promise';

const TEST_MODE = process.env.TEST_MODE === 'true';
const TEST_TAG = process.env.TEST_TAG || '[TELECALLER-TEST]';
const dbName = process.env.DB_NAME_TELECALLER;

if (!TEST_MODE) {
  console.error('Refusing to run: TEST_MODE is not true in .env.');
  process.exit(1);
}
if (!/staging|test/i.test(dbName)) {
  console.error(`Refusing to run: DB_NAME_TELECALLER (${dbName}) doesn't look like a test schema.`);
  process.exit(1);
}

const argOpps = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n));

const conn = await mysql.createConnection({
  host: process.env.DB_HOST, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: dbName, multipleStatements: true,
});

let opps = argOpps;
if (!opps.length) {
  const [rows] = await conn.query(
    `SELECT opportunity_doc_entry FROM lead_extensions
      WHERE customer_name LIKE ? OR customer_card_code LIKE ?`,
    [`${TEST_TAG}%`, `${TEST_TAG}%`],
  );
  opps = rows.map((r) => r.opportunity_doc_entry);
}

if (!opps.length) {
  console.log(`No test-tagged leads found (tag="${TEST_TAG}"). Nothing to delete.`);
  await conn.end();
  process.exit(0);
}
console.log(`Deleting ${opps.length} lead(s): ${opps.join(', ')}`);

const [quotes] = await conn.query(
  'SELECT id FROM quotations WHERE opportunity_doc_entry IN (?)', [opps],
).catch(() => [[]]);
const quoteIds = quotes.map((q) => q.id);
if (quoteIds.length) {
  const [r] = await conn.query('DELETE FROM quotation_line_items WHERE quotation_id IN (?)', [quoteIds]);
  console.log(`  quotation_line_items: ${r.affectedRows}`);
}

const [tblRows] = await conn.query(
  `SELECT DISTINCT TABLE_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'opportunity_doc_entry'`,
  [dbName],
);

const tables = tblRows
  .map((t) => t.TABLE_NAME)
  .filter((t) => t !== 'lead_extensions')
  .concat('lead_extensions');

await conn.query('SET FOREIGN_KEY_CHECKS = 0');
for (const t of tables) {
  const [r] = await conn.query(`DELETE FROM \`${t}\` WHERE opportunity_doc_entry IN (?)`, [opps]);
  if (r.affectedRows) console.log(`  ${t}: ${r.affectedRows}`);
}
await conn.query('SET FOREIGN_KEY_CHECKS = 1');
await conn.end();

console.log('\n✅ Done. Test-tagged leads and their history removed.');
console.log('   (SAP BusinessPartners/Opportunities, if any, are not touched — use `npm run cleanup` to list those.)');
