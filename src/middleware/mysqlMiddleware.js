import dotenv from 'dotenv';
dotenv.config();
import mysql from 'mysql2';

const baseConfig = {
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  // P9.8 — the drip/first-contact/retouch/reconciliation scanners run serially on one
  // pm2 fork and share this pool. Default 10; raise via DB_POOL_LIMIT if the backfilled
  // base needs more headroom under load.
  connectionLimit: Number(process.env.DB_POOL_LIMIT) || 10,
  queueLimit: 0,
  waitForConnections: true,
  connectTimeout: 60000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 30000,
  // DS.5 — pin the driver to IST so DATETIME values round-trip consistently with
  // the process clock (TZ=Asia/Kolkata) and the istClock helper. India has no DST,
  // so the fixed +05:30 offset is exact year-round.
  timezone: '+05:30',
};

// Telecaller has its own schema (telecaller_crm) for the new tables. We also
// expose read-only handles to existing chesa schemas in case a controller
// needs to look up source / employee / product references.
const databases = {
  telecaller: mysql.createPool({
    ...baseConfig,
    database: process.env.DB_NAME_TELECALLER || 'telecaller_crm',
  }),
  sales: mysql.createPool({
    ...baseConfig,
    database: process.env.DB_NAME_SALES || 'sales',
  }),
  production: mysql.createPool({
    ...baseConfig,
    database: process.env.DB_NAME_PRODUCTION || 'production_dashboard',
  }),
};

// Verify pools at boot — same pattern as chesa_api_gateway.
Object.keys(databases).forEach((dbName) => {
  databases[dbName].getConnection((err, connection) => {
    if (err) {
      console.error(`Error connecting to ${dbName} database:`, err.message);
    } else {
      console.log(`Connected to ${dbName} database pool`);
      connection.release();
    }
  });
});

process.on('SIGINT', () => {
  console.log('Closing database connections...');
  Object.keys(databases).forEach((dbName) => databases[dbName].end());
  process.exit(0);
});

const mysqlMiddleware = (req, res, next) => {
  req.db = databases;
  next();
};

export { databases };
export default mysqlMiddleware;
