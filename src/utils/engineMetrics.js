import { databases } from '../middleware/mysqlMiddleware.js';

const pool = databases.telecaller;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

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
