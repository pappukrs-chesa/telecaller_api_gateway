-- Amendment 2 (Theme 3/4) — extend first_call_route so a "not interested" outcome can
-- stamp the displayed route, and timing/budget leads can show a 'nurture' route.
--   genuine_no / already_purchased -> 'not_interested'
--   timing_budget (6-month funnel) -> 'nurture'
-- `stage` is VARCHAR(50) (001), so the new 'unqualified' and 'six_month_funnel' stage
-- values need NO schema change — only this ENUM gains values. Guarded: only MODIFY when
-- the enum doesn't already carry 'nurture'.

SET @has := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'lead_extensions'
    AND COLUMN_NAME = 'first_call_route'
    AND COLUMN_TYPE LIKE '%nurture%'
);
SET @d := IF(@has = 0,
  "ALTER TABLE lead_extensions MODIFY COLUMN first_call_route ENUM('online_meeting','physical_meeting','drip_info','pending','not_interested','nurture')",
  'DO 0'
);
PREPARE s FROM @d; EXECUTE s; DEALLOCATE PREPARE s;
