import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
dotenv.config();

const pool = await mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME_TELECALLER,
  multipleStatements: true,
});

const TABLES = [
  'notifications',
  'follow_up_tasks',
  'discount_approvals',
  'quotation_line_items',
  'quotations',
  'whatsapp_messages',
  'closure_records',
  'meeting_records',
  'drip_sequence_state',
  'lead_attempts',
  'lead_extensions',
];

try {

  console.log('── Before cleanup ─────────────────────');
  for (const t of TABLES) {
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    if (n > 0) console.log(`  ${t.padEnd(25)} ${n} rows`);
  }

  console.log('\n── Clearing tables ────────────────────');
  await pool.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of TABLES) {
    await pool.query(`TRUNCATE TABLE \`${t}\``);
    console.log(`  ✓ ${t}`);
  }
  await pool.query('SET FOREIGN_KEY_CHECKS = 1');

  console.log('\n── After cleanup ──────────────────────');
  for (const t of TABLES) {
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    console.log(`  ${t.padEnd(25)} ${n} rows`);
  }

  console.log('\n✓ Done. login and _migrations untouched.');
} catch (err) {
  console.error('Error:', err.message);
} finally {
  await pool.end();
}
