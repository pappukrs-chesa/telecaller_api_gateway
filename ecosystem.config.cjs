// PM2 process file for the Telecaller API gateway (production).
//
//   pm2 start ecosystem.config.cjs        # start
//   pm2 reload telecaller_api_gateway     # zero-downtime reload after a deploy
//   pm2 restart telecaller_api_gateway    # hard restart (use after .env changes)
//   pm2 logs telecaller_api_gateway       # tail logs
//   pm2 save                              # persist across reboots (with pm2 startup)
//
// NOTE: .cjs extension is intentional — package.json is "type":"module" (ESM),
// but PM2 config files must be CommonJS (module.exports), so .cjs forces CJS.
// Run `mkdir -p logs` once in the project root for the log paths below.

module.exports = {
  apps: [
    {
      name: 'telecaller_api_gateway',
      cwd: '/var/www/html/telecaller_api_gateway',
      script: 'src/app.js',

      // Required at runtime (mirrors `npm start`): some deps need legacy OpenSSL.
      node_args: '--openssl-legacy-provider',

      // Single instance / fork mode — the app runs BullMQ cron workers
      // (drip, SLA, follow-up, idle, reactivation, notifications, SAP-ingest)
      // and a per-process SAP session cache; do NOT run multiple instances.
      exec_mode: 'fork',
      instances: 1,

      autorestart: true,
      watch: false,
      max_memory_restart: '600M',
      kill_timeout: 8000,          // give in-flight SAP/DB calls time to finish

      // PORT + NODE_ENV come from here; everything else (DB_*, SAP creds,
      // WHATSAPP_*, JWT_SECRET, SERVER_PUBLIC_URL, REDIS_URL, …) loads from
      // the project's .env via dotenv. dotenv does not override PM2-set vars,
      // so PORT=4901 here wins.
      env: {
        NODE_ENV: 'production',
        PORT: 4901,
        // DS.5 — pin the process clock to IST so cron slots, skip-Sunday logic and
        // the istClock helper resolve to Asia/Kolkata regardless of host timezone.
        // India has no DST, so this is stable year-round.
        TZ: 'Asia/Kolkata',
      },

      error_file: './logs/telecaller-err.log',
      out_file: './logs/telecaller-out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
