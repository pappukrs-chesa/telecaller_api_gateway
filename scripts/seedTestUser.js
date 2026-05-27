// Inserts a single telecaller user so you can log in for smoke testing.
//   npm run seed:user
//
// Defaults: username=tester, password=test123 (md5 hash to match the
// existing chesa login convention).

import dotenv from 'dotenv';
dotenv.config();

import crypto from 'crypto';
import mysql from 'mysql2/promise';

const USERNAME = process.env.SEED_USERNAME || 'tester';
const PASSWORD = process.env.SEED_PASSWORD || 'test123';
const ROLE = process.env.SEED_ROLE || 'telecaller';

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME_TELECALLER,
  });

  const hash = crypto.createHash('md5').update(PASSWORD).digest('hex');
  await conn.query(
    `INSERT INTO login (username, password, role, full_name, active)
     VALUES (?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE password = VALUES(password), role = VALUES(role), active = 1`,
    [USERNAME, hash, ROLE, 'Test Telecaller'],
  );
  await conn.end();
  console.log(`seeded user: ${USERNAME} / ${PASSWORD} (role=${ROLE})`);
}

main().catch((err) => {
  console.error('seed failed:', err.message);
  process.exit(1);
});
