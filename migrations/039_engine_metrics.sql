-- P7.2 — per-tick scheduler health sink. Each background engine (drip, first-contact,
-- reconciliation, …) records one row per run so observability has somewhere to READ
-- from (stale-engine alert, manager flow-oversight). The drip engine's rich per-tick
-- result {processed,sent,anchors,completed,parked} maps to explicit columns; any
-- engine-specific extras are kept verbatim in `detail` JSON. Idle ticks still record
-- a row (processed=0) so "engine last ran at X" is always answerable.

CREATE TABLE IF NOT EXISTS engine_tick_metrics (
  id INT AUTO_INCREMENT PRIMARY KEY,
  engine VARCHAR(64) NOT NULL,
  processed INT NOT NULL DEFAULT 0,
  sent INT NOT NULL DEFAULT 0,
  anchors INT NOT NULL DEFAULT 0,
  completed INT NOT NULL DEFAULT 0,
  parked INT NOT NULL DEFAULT 0,
  detail JSON NULL,
  ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_engine_time (engine, ran_at)
);
