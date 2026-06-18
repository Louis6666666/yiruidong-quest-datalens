-- The scheduler was originally bootstrapped disabled for safety, but this
-- deployment expects unattended weekly collection. Enable the legacy config
-- and ensure an enabled weekly task exists for all future boots.

UPDATE scheduler_config
SET enabled = 1,
    mode = 'weekly',
    day_of_week = 1,
    hour = 3,
    minute = 0,
    updated_at = datetime('now')
WHERE id = 1;

UPDATE scheduler_tasks
SET enabled = 1,
    granularity = 'weekly',
    cadence = 'weekly',
    day_of_week = 1,
    day_of_month = NULL,
    hour = 3,
    minute = 0,
    label = COALESCE(label, 'Weekly product data collection'),
    updated_at = datetime('now')
WHERE granularity = 'weekly'
  AND cadence = 'weekly'
  AND day_of_week = 1;

INSERT INTO scheduler_tasks
  (granularity, cadence, day_of_week, day_of_month, hour, minute, enabled, label)
SELECT
  'weekly', 'weekly', 1, NULL, 3, 0, 1, 'Weekly product data collection'
WHERE NOT EXISTS (
  SELECT 1
  FROM scheduler_tasks
  WHERE granularity = 'weekly'
    AND cadence = 'weekly'
    AND day_of_week = 1
);
