-- S9.5-T3 — STAGING ONLY rehearsal fixture (synthetic). Gives the staging Friday
-- series (9ae8cfb8…) the shape prod has before the backfill: a 'completed'
-- 2026-08-14 18:00 WIB instance carrying app check-ins. The staging series has
-- no such instance of its own (it starts 2026-10-09).
--   • instance 95950003-…-000000000814 (fixed id = t3-env.json staging.aug_instance)
--   • 2 'volunteer_checkin' rows by the 2nd staging admin, for the 4th and 5th
--     active [SYNTH] people by id — the synthetic mapping (t3-synth.ts) uses the
--     first 6, so one of them (p3) is also in the Aug plan and one (p4) is not.
-- Idempotent (ON CONFLICT DO NOTHING). Refuses to run anywhere but staging.
-- Left in place afterwards as the staging mirror of the backfill.

BEGIN;

DO $fx$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM events WHERE id = '9ae8cfb8-ba56-48da-bec3-a4242b1260c9' AND name = 'Project Day Staging') THEN
    RAISE EXCEPTION 'staging Friday series not found — this fixture is staging-only; aborting';
  END IF;
  IF (SELECT count(*) FROM people WHERE full_name LIKE '[SYNTH]%' AND deleted_at IS NULL AND anonymized_at IS NULL) < 6 THEN
    RAISE EXCEPTION 'fewer than 6 active [SYNTH] people — aborting';
  END IF;
END
$fx$;

INSERT INTO event_instances (id, event_id, scheduled_at, event_name_snapshot, event_name_snapshot_id, status)
SELECT '95950003-0000-4000-8000-000000000814', e.id, TIMESTAMPTZ '2026-08-14 18:00:00+07', e.name, e.name_id, 'completed'
  FROM events e WHERE e.id = '9ae8cfb8-ba56-48da-bec3-a4242b1260c9'
ON CONFLICT DO NOTHING;

WITH s AS (
  SELECT id, row_number() OVER (ORDER BY id) AS rn
    FROM people WHERE full_name LIKE '[SYNTH]%' AND deleted_at IS NULL AND anonymized_at IS NULL
)
INSERT INTO attendance (event_instance_id, person_id, checked_in_at, checked_in_by, source)
SELECT '95950003-0000-4000-8000-000000000814', s.id,
       TIMESTAMPTZ '2026-08-14 17:40:00+07' + (s.rn - 4) * INTERVAL '5 minutes',
       'f93e8796-fc28-47de-9f6a-f68c259eecc0', 'volunteer_checkin'
  FROM s WHERE s.rn IN (4, 5)
ON CONFLICT DO NOTHING;

SELECT jsonb_build_object(
  'aug_instance', (SELECT jsonb_build_object('id', id, 'wib', (scheduled_at AT TIME ZONE 'Asia/Jakarta')::text, 'status', status)
                     FROM event_instances WHERE id = '95950003-0000-4000-8000-000000000814'),
  'app_checkins', (SELECT count(*) FROM attendance WHERE event_instance_id = '95950003-0000-4000-8000-000000000814' AND source = 'volunteer_checkin')
) AS fixture;

COMMIT;
