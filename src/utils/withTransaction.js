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
