import dotenv from 'dotenv';
dotenv.config();
import mysql from 'mysql2';

const baseConfig = {
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,

  connectionLimit: Number(process.env.DB_POOL_LIMIT) || 10,
  queueLimit: 0,
  waitForConnections: true,
  connectTimeout: 60000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 30000,

  timezone: '+05:30',
};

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
