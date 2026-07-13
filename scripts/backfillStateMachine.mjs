import dotenv from 'dotenv';
dotenv.config();
import { databases } from '../src/middleware/mysqlMiddleware.js';
import { findOrphans } from '../src/queues/processors/reconciliation.processor.js';

const APPLY = process.argv.includes('--apply');
const pool = databases.telecaller;
const q = (sql, params = []) =>
  new Promise((res, rej) => pool.query(sql, params, (e, r) => (e ? rej(e) : res(r))));

const log = (...a) => console.log(`[backfill]${APPLY ? '' : ' (dry-run)'}`, ...a);

async function main() {
  log('starting — mode:', APPLY ? 'APPLY (writing)' : 'DRY-RUN (no writes)');

  const [cb] = await q(`SELECT COUNT(*) AS n FROM lead_extensions WHERE callback_retry_count IS NULL`);
  log(`callback_retry_count NULL → 0: ${cb.n} row(s)`);
  if (APPLY && cb.n) await q(`UPDATE lead_extensions SET callback_retry_count = 0 WHERE callback_retry_count IS NULL`);

  const [rq] = await q(`SELECT COUNT(*) AS n FROM lead_extensions WHERE requalify_pending IS NULL`);
  log(`requalify_pending NULL → FALSE: ${rq.n} row(s)`);
  if (APPLY && rq.n) await q(`UPDATE lead_extensions SET requalify_pending = FALSE WHERE requalify_pending IS NULL`);

  const [orig] = await q(
    `SELECT COUNT(*) AS n FROM drip_sequence_state WHERE status = 'active' AND (origin_outcome IS NULL OR origin_outcome = '')`,
  );
  log(`active drips missing origin_outcome → 'backfilled': ${orig.n} row(s)`);
  if (APPLY && orig.n) {
    await q(
      `UPDATE drip_sequence_state SET origin_outcome = 'backfilled'
        WHERE status = 'active' AND (origin_outcome IS NULL OR origin_outcome = '')`,
    );
  }

  const orphans = await findOrphans(pool, 10000);
  log(`reconciliation: ${orphans.length} orphan(s) — non-terminal leads with nothing scheduled`);
  if (orphans.length) {
    log('  sample (up to 20):');
    for (const o of orphans.slice(0, 20)) {
      log(`   #${o.id} stage=${o.stage} assigned=${o.assigned_to ?? '—'}`);
    }
    log('  → resolve these (re-seed first contact / enter drip / close) before flipping go-live.');
  }

  log('done.', APPLY ? 'Backfill applied.' : 'No writes performed — re-run with --apply to write.');
}

main()
  .catch((e) => { console.error('[backfill] FAILED:', e.message); process.exitCode = 1; })
  .finally(async () => {
    for (const k of Object.keys(databases)) await new Promise((r) => databases[k].end(() => r()));
    process.exit(process.exitCode || 0);
  });
