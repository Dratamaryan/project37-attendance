-- S9.5-T3 — attendance backfill Jan–Aug 2026 for the 2nd-Friday "Project Day" series.
--
-- ONE transaction. Any RAISE EXCEPTION aborts it and nothing is written.
--   0. Plan sanity: exactly the 8 months Jan..Aug in order, with the fixed WIB
--      dates; no duplicate person inside a month.
--   1. Preflight:
--      • the event row matches the header (id, name, event_type, recurrence_rule,
--        active);
--      • the actor is an active admin app_user;
--      • the Aug instance exists, belongs to the event, has WIB date 2026-08-14
--        and is not cancelled;
--      • no other instance of the event sits in [2026-01-01, 2026-09-01) WIB
--        besides the 8 targets, and any Jan–Jul target that already exists is
--        'completed';
--      • every planned person exists and is neither soft-deleted nor anonymized.
--   2. Instances: Jan–Jul are inserted at 18:00 WIB as 'completed', with
--      snapshot names taken from the event row, ON CONFLICT (event_id,
--      scheduled_at) DO NOTHING. Every target id is then resolved by
--      (event_id, scheduled_at). Aug reuses the existing instance.
--   3. Attendance: (instance, person, checked_in_at = the instance's scheduled_at,
--      checked_in_by = actor, source 'backfill') ON CONFLICT (event_instance_id,
--      person_id) DO NOTHING. Asserts inserted + already_present = expected for
--      each instance.
--   4. Post-assert: attendance outside the target instances is unchanged;
--      pre-existing rows on the target instances are unchanged (app check-ins
--      keep checked_in_at / source / checked_in_by); instances other than the
--      newly created ones are unchanged; every new row is source='backfill',
--      checked_in_by = actor and checked_in_at = its instance's scheduled_at.
--   5. Audit: ONE row 'attendance.backfill' (entity 'event', actor = checked_in_by)
--      with per-month expected/inserted/already_present, the mapping and
--      workbook SHA-256 and the generator commit. A re-run that writes nothing
--      logs nothing; already_checked_in is not audited either.
--   6. Result: one row, `result` (jsonb), with every count.
--
-- Modes (only the wrapper lines differ; the body is identical):
--   preview  BEGIN READ ONLY … ROLLBACK  no writes; inserted = would insert
--   dry-run  BEGIN … ROLLBACK            full run, rolled back
--   apply    BEGIN … COMMIT
-- Never DELETEs and never creates people. Sep/Oct/Nov are out of the window.
-- No PII: ids, dates and counts only.
-- GENERATED from scripts/s9-5/t3-backfill.template.sql by scripts/s9-5/t3-backfill.ts.

-- @@TXN_BEGIN@@

-- >>> HEADER
-- (template placeholder — replaced by t3-backfill.ts)
-- <<< HEADER

DO $t3$
DECLARE
  c_trigger  CONSTANT text        := 's9_5_t3_attendance_backfill';
  c_win_from CONSTANT timestamptz := TIMESTAMPTZ '2026-01-01 00:00:00+07';
  c_win_to   CONSTANT timestamptz := TIMESTAMPTZ '2026-09-01 00:00:00+07';
  c_months   CONSTANT text[]      := ARRAY['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug'];
  c_dates    CONSTANT text[]      := ARRAY['2026-01-09','2026-02-13','2026-03-13','2026-04-10',
                                           '2026-05-08','2026-06-12','2026-07-10','2026-08-14'];
  v_env      text    := current_setting('s95t3.env');
  v_mode     text    := current_setting('s95t3.mode');
  v_hdr      jsonb   := current_setting('s95t3.header')::jsonb;
  v_meta     jsonb   := current_setting('s95t3.meta')::jsonb;
  v_plan     jsonb   := current_setting('s95t3.plan')::jsonb;
  v_ro       boolean := current_setting('transaction_read_only') = 'on';
  v_event_id uuid    := (v_hdr #>> '{event,id}')::uuid;
  v_aug_id   uuid    := (v_hdr #>> '{aug_instance,id}')::uuid;
  v_actor    uuid    := (v_hdr ->> 'actor')::uuid;
  v_ev       events%ROWTYPE;
  v_aug      event_instances%ROWTYPE;
  v_targets  timestamptz[];
  v_persons  uuid[];
  v_bad      text;
  v_n        integer;
  m          record;
  v_at       timestamptz;
  v_inst_id  uuid;
  v_status   instance_status_enum;
  v_created  integer;
  v_present  integer;
  v_inserted integer;
  v_expected integer;
  v_created_ids uuid[] := '{}';
  v_target_ids  uuid[] := '{}';
  v_pre_ids     uuid[];
  v_months   jsonb   := '[]'::jsonb;
  v_tot_exp  integer := 0;
  v_tot_pre  integer := 0;
  v_tot_ins  integer := 0;
  v_audit    integer := 0;
  v_outside_before text;
  v_outside_after  text;
  v_pre_before     text;
  v_pre_after      text;
  v_inst_before    text;
  v_inst_after     text;
BEGIN
  IF v_mode NOT IN ('preview', 'dry-run', 'apply') OR ((v_mode = 'preview') <> v_ro) THEN
    RAISE EXCEPTION '[%] mode % does not match transaction_read_only=% — aborting', v_env, v_mode, v_ro;
  END IF;

  -- 0. Plan sanity
  IF jsonb_typeof(v_plan) <> 'array' OR jsonb_array_length(v_plan) <> 8
     OR (SELECT array_agg(x->>'month' ORDER BY o) FROM jsonb_array_elements(v_plan) WITH ORDINALITY t(x, o)) IS DISTINCT FROM c_months
     OR (SELECT array_agg(x->>'date'  ORDER BY o) FROM jsonb_array_elements(v_plan) WITH ORDINALITY t(x, o)) IS DISTINCT FROM c_dates THEN
    RAISE EXCEPTION '[%] plan malformed: expected months Jan..Aug with the fixed WIB dates — aborting', v_env;
  END IF;
  SELECT string_agg(x->>'month', ',') INTO v_bad
    FROM jsonb_array_elements(v_plan) x
   WHERE (SELECT count(*) FROM jsonb_array_elements_text(x->'persons'))
      <> (SELECT count(DISTINCT p) FROM jsonb_array_elements_text(x->'persons') p);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '[%] plan has duplicate persons in month(s) % — aborting', v_env, v_bad;
  END IF;

  -- 1a. Event row (locked against concurrent edits when writing)
  SELECT * INTO v_ev FROM events WHERE id = v_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '[%] event % not found — wrong environment? aborting', v_env, v_event_id;
  END IF;
  IF v_ev.name <> v_hdr #>> '{event,name}'
     OR v_ev.event_type::text <> v_hdr #>> '{event,event_type}'
     OR v_ev.recurrence_rule IS DISTINCT FROM v_hdr #>> '{event,recurrence_rule}'
     OR v_ev.active <> (v_hdr #>> '{event,active}')::boolean THEN
    RAISE EXCEPTION '[%] event % does not match header (name/event_type/recurrence_rule/active) — aborting', v_env, v_event_id;
  END IF;
  IF NOT v_ro THEN
    PERFORM 1 FROM events WHERE id = v_event_id FOR UPDATE;
  END IF;

  -- 1b. Actor
  IF NOT EXISTS (SELECT 1 FROM app_users WHERE id = v_actor AND role = 'admin' AND active) THEN
    RAISE EXCEPTION '[%] actor % is not an active admin app_user — aborting', v_env, v_actor;
  END IF;

  -- 1c. Aug instance
  SELECT * INTO v_aug FROM event_instances WHERE id = v_aug_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '[%] Aug instance % not found — aborting', v_env, v_aug_id;
  END IF;
  IF v_aug.event_id <> v_event_id
     OR (v_aug.scheduled_at AT TIME ZONE 'Asia/Jakarta')::date <> DATE '2026-08-14'
     OR v_aug.status = 'cancelled' THEN
    RAISE EXCEPTION '[%] Aug instance % is not the event''s non-cancelled 2026-08-14 WIB instance — aborting', v_env, v_aug_id;
  END IF;

  -- 1d. Window: only the 8 targets; existing Jan–Jul targets must be 'completed'
  SELECT array_agg((d || ' 18:00:00+07')::timestamptz ORDER BY d) || v_aug.scheduled_at INTO v_targets
    FROM unnest(c_dates[1:7]) d;
  SELECT string_agg(id::text || '@' || (scheduled_at AT TIME ZONE 'Asia/Jakarta')::text, ', ' ORDER BY scheduled_at) INTO v_bad
    FROM event_instances
   WHERE event_id = v_event_id AND scheduled_at >= c_win_from AND scheduled_at < c_win_to
     AND (NOT (scheduled_at = ANY (v_targets))
          OR (id <> v_aug_id AND status <> 'completed'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '[%] unexpected instance(s) of the event in Jan–Aug 2026 WIB (stray time or not completed): % — aborting', v_env, v_bad;
  END IF;

  -- 1e. Persons: exist, not soft-deleted, not anonymized
  SELECT array_agg(DISTINCT p::uuid) INTO v_persons
    FROM jsonb_array_elements(v_plan) x, jsonb_array_elements_text(x->'persons') p;
  v_persons := COALESCE(v_persons, '{}');
  SELECT count(*) INTO v_n FROM unnest(v_persons) u WHERE NOT EXISTS (SELECT 1 FROM people p WHERE p.id = u);
  IF v_n > 0 THEN
    RAISE EXCEPTION '[%] % planned person(s) do not exist — aborting', v_env, v_n;
  END IF;
  SELECT string_agg(left(id::text, 8), ',' ORDER BY id) INTO v_bad
    FROM people WHERE id = ANY (v_persons) AND (deleted_at IS NOT NULL OR anonymized_at IS NOT NULL);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '[%] planned person(s) soft-deleted or anonymized: % — aborting', v_env, v_bad;
  END IF;

  -- 2. Pre-write fingerprints for the post-assert
  SELECT array_agg(a.id) INTO v_pre_ids
    FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
   WHERE ei.event_id = v_event_id AND ei.scheduled_at = ANY (v_targets);
  v_pre_ids := COALESCE(v_pre_ids, '{}');
  SELECT md5(COALESCE(string_agg(concat_ws('|', id, event_instance_id, person_id, checked_in_at, checked_in_by, source), ';' ORDER BY id), ''))
    INTO v_pre_before FROM attendance WHERE id = ANY (v_pre_ids);
  SELECT md5(COALESCE(string_agg(concat_ws('|', a.id, a.event_instance_id, a.person_id, a.checked_in_at, a.checked_in_by, a.source), ';' ORDER BY a.id), ''))
    INTO v_outside_before
    FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
   WHERE NOT (ei.event_id = v_event_id AND ei.scheduled_at = ANY (v_targets));
  SELECT md5(COALESCE(string_agg(concat_ws('|', id, event_id, scheduled_at, status, event_name_snapshot, event_name_snapshot_id, notes), ';' ORDER BY id), ''))
    INTO v_inst_before FROM event_instances;

  -- 3. Per month: instance, then attendance
  FOR m IN
    SELECT o, x->>'month' AS month, x->>'date' AS d,
           ARRAY(SELECT p::uuid FROM jsonb_array_elements_text(x->'persons') p ORDER BY 1) AS persons
      FROM jsonb_array_elements(v_plan) WITH ORDINALITY t(x, o) ORDER BY o
  LOOP
    v_created := 0;
    v_inst_id := NULL;
    IF m.month = 'Aug' THEN
      v_at := v_aug.scheduled_at;
      v_inst_id := v_aug.id;
    ELSE
      v_at := (m.d || ' 18:00:00+07')::timestamptz;
      IF NOT v_ro THEN
        INSERT INTO event_instances (event_id, scheduled_at, event_name_snapshot, event_name_snapshot_id, status)
        VALUES (v_event_id, v_at, v_ev.name, v_ev.name_id, 'completed')
        ON CONFLICT (event_id, scheduled_at) DO NOTHING;
        GET DIAGNOSTICS v_created = ROW_COUNT;
      END IF;
      SELECT id, status INTO v_inst_id, v_status
        FROM event_instances WHERE event_id = v_event_id AND scheduled_at = v_at;
      IF FOUND AND v_status <> 'completed' THEN
        RAISE EXCEPTION '[%] % instance % is %, expected completed — aborting', v_env, m.month, v_inst_id, v_status;
      END IF;
      IF NOT FOUND AND NOT v_ro THEN
        RAISE EXCEPTION '[%] % instance could not be resolved — aborting', v_env, m.month;
      END IF;
      IF v_created = 1 THEN
        v_created_ids := v_created_ids || v_inst_id;
      END IF;
    END IF;
    IF v_inst_id IS NOT NULL THEN
      v_target_ids := v_target_ids || v_inst_id;
    END IF;

    v_expected := cardinality(m.persons);
    IF v_inst_id IS NULL THEN
      v_present := 0;
    ELSE
      SELECT count(*) INTO v_present FROM attendance
       WHERE event_instance_id = v_inst_id AND person_id = ANY (m.persons);
    END IF;

    IF v_ro THEN
      v_inserted := v_expected - v_present;  -- would insert
    ELSE
      INSERT INTO attendance (event_instance_id, person_id, checked_in_at, checked_in_by, source)
      SELECT v_inst_id, u, v_at, v_actor, 'backfill' FROM unnest(m.persons) u
      ON CONFLICT (event_instance_id, person_id) DO NOTHING;
      GET DIAGNOSTICS v_inserted = ROW_COUNT;
    END IF;
    IF v_inserted + v_present <> v_expected THEN
      RAISE EXCEPTION '[%] % : inserted % + already_present % <> expected % — aborting',
        v_env, m.month, v_inserted, v_present, v_expected;
    END IF;

    v_tot_exp := v_tot_exp + v_expected;
    v_tot_pre := v_tot_pre + v_present;
    v_tot_ins := v_tot_ins + v_inserted;
    v_months := v_months || jsonb_build_object(
      'month', m.month, 'date', m.d, 'instance_id', v_inst_id, 'instance_created', v_created = 1,
      'expected', v_expected, 'inserted', v_inserted, 'already_present', v_present);
  END LOOP;

  -- 4. Post-assert (writing modes only; a failure rolls everything back)
  IF NOT v_ro THEN
    SELECT md5(COALESCE(string_agg(concat_ws('|', id, event_instance_id, person_id, checked_in_at, checked_in_by, source), ';' ORDER BY id), ''))
      INTO v_pre_after FROM attendance WHERE id = ANY (v_pre_ids);
    IF v_pre_after IS DISTINCT FROM v_pre_before THEN
      RAISE EXCEPTION '[%] post-assert: pre-existing attendance on target instances changed — aborting', v_env;
    END IF;
    SELECT md5(COALESCE(string_agg(concat_ws('|', a.id, a.event_instance_id, a.person_id, a.checked_in_at, a.checked_in_by, a.source), ';' ORDER BY a.id), ''))
      INTO v_outside_after
      FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
     WHERE NOT (ei.event_id = v_event_id AND ei.scheduled_at = ANY (v_targets));
    IF v_outside_after IS DISTINCT FROM v_outside_before THEN
      RAISE EXCEPTION '[%] post-assert: attendance outside the 8 target instances changed — aborting', v_env;
    END IF;
    SELECT md5(COALESCE(string_agg(concat_ws('|', id, event_id, scheduled_at, status, event_name_snapshot, event_name_snapshot_id, notes), ';' ORDER BY id), ''))
      INTO v_inst_after FROM event_instances WHERE NOT (id = ANY (v_created_ids));
    IF v_inst_after IS DISTINCT FROM v_inst_before THEN
      RAISE EXCEPTION '[%] post-assert: pre-existing event_instances changed — aborting', v_env;
    END IF;
    SELECT count(*) INTO v_n
      FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
     WHERE a.event_instance_id = ANY (v_target_ids) AND NOT (a.id = ANY (v_pre_ids));
    IF v_n <> v_tot_ins THEN
      RAISE EXCEPTION '[%] post-assert: % new attendance rows, expected % — aborting', v_env, v_n, v_tot_ins;
    END IF;
    SELECT count(*) INTO v_n
      FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
     WHERE a.event_instance_id = ANY (v_target_ids) AND NOT (a.id = ANY (v_pre_ids))
       AND (a.source IS DISTINCT FROM 'backfill' OR a.checked_in_by <> v_actor OR a.checked_in_at <> ei.scheduled_at);
    IF v_n <> 0 THEN
      RAISE EXCEPTION '[%] post-assert: % new rows with wrong source/checked_in_by/checked_in_at — aborting', v_env, v_n;
    END IF;

    -- 5. ONE run-level audit row, only when something was written
    IF v_tot_ins > 0 OR cardinality(v_created_ids) > 0 THEN
      PERFORM log_audit(
        v_actor,
        'attendance.backfill',
        'event',
        v_event_id::text,
        jsonb_build_object(
          'trigger',            c_trigger,
          'env',                v_env,
          'mode',               v_mode,
          'source',             'backfill',
          'instances_created',  cardinality(v_created_ids),
          'expected',           v_tot_exp,
          'inserted',           v_tot_ins,
          'already_present',    v_tot_pre,
          'per_month',          v_months,
          'mapping_sha256',     v_meta->>'mapping_sha256',
          'workbook_sha256',    v_meta->>'workbook_sha256',
          'generator_commit',   v_meta->>'generator_commit',
          'generator_dirty',    (v_meta->>'generator_dirty')::boolean
        ),
        NULL,
        NULL
      );
      SELECT count(*) INTO v_audit FROM audit_log
       WHERE action = 'attendance.backfill' AND created_at = now() AND details_json->>'trigger' = c_trigger;
      IF v_audit <> 1 THEN
        RAISE EXCEPTION '[%] post-assert: expected 1 audit row, got % — aborting', v_env, v_audit;
      END IF;
    END IF;
  END IF;

  -- 6. Result
  PERFORM set_config('s95t3.result', jsonb_build_object(
    'env', v_env, 'mode', v_mode, 'read_only', v_ro,
    'event_id', v_event_id, 'actor', v_actor,
    'instances_created', cardinality(v_created_ids),
    'expected', v_tot_exp, 'inserted', v_tot_ins, 'already_present', v_tot_pre,
    'audit_rows', v_audit, 'per_month', v_months,
    'active_admins', (SELECT jsonb_agg(id ORDER BY id) FROM app_users WHERE role = 'admin' AND active)
  )::text, true);
END
$t3$;

SELECT current_setting('s95t3.result') AS result;

-- @@TXN_END@@
