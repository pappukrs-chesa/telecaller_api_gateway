// P7.2 — scheduler heartbeat metrics sink. Background engines (drip, first-contact,
// reconciliation, …) resolve a small per-tick result object that startWorkers() would
// otherwise drop on the floor. recordTick() persists it to engine_tick_metrics so the
// stale-engine alert (app.js) and the manager flow-oversight view (analytics.js) have a
// readable source. Fire-and-forget — a metrics write must never break a real tick.

import { databases } from '../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// Persist one engine tick. `result` is whatever the processor returned; the well-known
// drip fields map to columns, the whole object is kept in `detail` for engine-specific
// extras (e.g. reconciliation's {orphans,notified}, retouch's {reseeded}).
export function recordTick(engine, result = {}) {
  const r = result || {};
  return new Promise((resolve) => {
    pool.query(
      `INSERT INTO engine_tick_metrics (engine, processed, sent, anchors, completed, parked, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [engine, num(r.processed), num(r.sent), num(r.anchors), num(r.completed), num(r.parked), JSON.stringify(r)],
      (err) => {
        if (err) console.warn(`[engine-metrics] recordTick(${engine}) failed:`, err.message);
        resolve();
      },
    );
  });
}

// Newest tick for an engine (or null). Takes a pool so request handlers can pass
// req.db.telecaller; the stale-engine watcher passes the module pool.
export function getLatestTick(p, engine) {
  return new Promise((resolve, reject) => {
    p.query(
      `SELECT engine, processed, sent, anchors, completed, parked, detail, ran_at
         FROM engine_tick_metrics WHERE engine = ? ORDER BY ran_at DESC LIMIT 1`,
      [engine],
      (err, rows) => (err ? reject(err) : resolve(rows[0] || null)),
    );
  });
}
