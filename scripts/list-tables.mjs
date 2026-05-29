import mysql from 'mysql2';
import dotenv from 'dotenv';
dotenv.config();

const pool = mysql.createPool({
  host: process.env.DB_HOST, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME_TELECALLER,
});
pool.query('SHOW TABLES', (err, rows) => {
  if (err) { console.error(err.message); }
  else { rows.forEach(r => console.log(Object.values(r)[0])); }
  pool.end();
});
