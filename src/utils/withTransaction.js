// Transaction helper (P1.0a).
//
// The app's mysql2 pools are autocommit — nothing runs in a transaction today.
// The outcome→route dispatcher (routeOutcome) performs several writes per call
// (advance/exit a drip, stamp a reason, set a callback, move a stage, schedule a
// nudge); a crash or error mid-route must not leave a lead half-moved. This runs
// `fn(tx)` on a single dedicated connection inside BEGIN…COMMIT, rolling back on
// any throw.
//
// `tx.query(sql, params)` returns a promise resolving to rows — the same shape
// controllers already use via their own promiseQuery wrappers, so route logic
// reads identically whether or not it's transactional.
export const withTransaction = (pool, fn) =>
  new Promise((resolve, reject) => {
    pool.getConnection((connErr, connection) => {
      if (connErr) return reject(connErr);

      connection.beginTransaction(async (txErr) => {
        if (txErr) {
          connection.release();
          return reject(txErr);
        }

        const tx = {
          raw: connection,
          query: (sql, params = []) =>
            new Promise((res, rej) =>
              connection.query(sql, params, (qErr, rows) => (qErr ? rej(qErr) : res(rows))),
            ),
        };

        try {
          const result = await fn(tx);
          connection.commit((commitErr) => {
            if (commitErr) {
              return connection.rollback(() => {
                connection.release();
                reject(commitErr);
              });
            }
            connection.release();
            resolve(result);
          });
        } catch (fnErr) {
          connection.rollback(() => {
            connection.release();
            reject(fnErr);
          });
        }
      });
    });
  });
