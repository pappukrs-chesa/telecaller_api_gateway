import dotenv from 'dotenv';
dotenv.config();
import { databases } from '../../src/middleware/mysqlMiddleware.js';

export const pool = databases.telecaller;

export const q = (sql, params = []) =>
  new Promise((res, rej) => pool.query(sql, params, (e, r) => (e ? rej(e) : res(r))));

const LEAD_TABLES = [
  'lead_extensions', 'call_nudges', 'drip_sequence_state', 'drip_sequence_history',
  'lead_attempts', 'first_contact_state', 'whatsapp_inbound', 'whatsapp_messages',
];

export async function cleanupLeads(ids) {
  if (!ids || !ids.length) return;
  const list = ids.join(',');
  for (const t of LEAD_TABLES) {
    await q(`DELETE FROM ${t} WHERE opportunity_doc_entry IN (${list})`).catch(() => {});
  }
  await q(`DELETE FROM notifications WHERE link IN (${ids.map((i) => `'/leads/${i}'`).join(',')})`).catch(() => {});
}

export async function seedLead(id, fields = {}) {
  await cleanupLeads([id]);
  const cols = { opportunity_doc_entry: id, assigned_to: 'tester', stage: 'new', ...fields };
  const keys = Object.keys(cols);
  await q(
    `INSERT INTO lead_extensions (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
    keys.map((k) => cols[k]),
  );
}

export async function closeAll() {
  for (const k of Object.keys(databases)) {
    await new Promise((r) => databases[k].end(() => r())).catch(() => {});
  }
}
