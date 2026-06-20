// Seed drip_message_content from the DRIP_CONTENT constant (idempotent).
//   npm run seed:drip
// Re-run after editing DRIP_CONTENT in src/apis/telecaller/controllers/dripContent.js.
import dotenv from 'dotenv';
dotenv.config();
import mysql from 'mysql2/promise';
import { seedDripContent } from '../src/apis/telecaller/controllers/dripContent.js';

const conn = await mysql.createConnection({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME_TELECALLER || 'telecaller_crm',
});
const query = async (sql, params = []) => {
  const [rows] = await conn.query(sql, params);
  return rows;
};

const n = await seedDripContent(query);
console.log(`seeded ${n} drip_message_content rows`);
await conn.end();
