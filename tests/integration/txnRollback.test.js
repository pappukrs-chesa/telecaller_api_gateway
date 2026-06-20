// Integration: withTransaction(pool, fn) BEGIN…COMMIT/ROLLBACK semantics against the
// real DB. Proves a throw mid-fn rolls back (the lead_extensions write does NOT persist),
// a normal return COMMITs (the write persists), and tx.query returns rows for a SELECT.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '../../src/utils/withTransaction.js';
import { pool, q, seedLead, cleanupLeads, closeAll } from '../helpers/db.mjs';

const ID = 992100;
const stageOf = async () =>
  (await q('SELECT stage AS v FROM lead_extensions WHERE opportunity_doc_entry = ?', [ID]))[0]?.v;

after(async () => { await cleanupLeads([ID]); await closeAll(); });

test('throw mid-fn rolls back — stage UPDATE does not persist', async () => {
  await seedLead(ID, { stage: 'new' });

  await assert.rejects(
    () =>
      withTransaction(pool, async (tx) => {
        await tx.query('UPDATE lead_extensions SET stage = ? WHERE opportunity_doc_entry = ?', ['archived', ID]);
        throw new Error('boom mid-transaction');
      }),
    /boom mid-transaction/,
  );

  // The UPDATE was inside the rolled-back txn — committed state is unchanged.
  assert.equal(await stageOf(), 'new');
});

test('normal return COMMITs — stage UPDATE persists', async () => {
  await seedLead(ID, { stage: 'new' });

  const result = await withTransaction(pool, async (tx) => {
    await tx.query('UPDATE lead_extensions SET stage = ? WHERE opportunity_doc_entry = ?', ['contacted', ID]);
    return 'done';
  });

  assert.equal(result, 'done');
  assert.equal(await stageOf(), 'contacted');
});

test('tx.query returns rows (an array) for a SELECT', async () => {
  await seedLead(ID, { stage: 'new' });

  const rows = await withTransaction(pool, (tx) =>
    tx.query('SELECT stage FROM lead_extensions WHERE opportunity_doc_entry = ?', [ID]),
  );

  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'new');
});
