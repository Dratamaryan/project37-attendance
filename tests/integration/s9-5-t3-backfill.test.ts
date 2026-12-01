// Integration tests for S9.5-T3 — attendance backfill (Jan–Aug 2026).
// Generator (scripts/s9-5/t3-backfill.ts) + rendered SQL run through psql in the
// LOCAL Docker DB only (docker exec — no URL, no key, no remote path). Synthetic
// workbook + synthetic people only ([SYNTH] names, test.invalid emails).
// Run: npm test -- s9-5-t3-backfill

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  MONTHS, MONTH_DATES, TEMPLATE_PATH, assertPhoneUtilTrustworthy, buildPlan, readWorkbookRows, renderSql,
  type EnvHeader, type Mapping, type Meta, type Mode, type PersonFlags, type Plan,
} from '../../scripts/s9-5/t3-backfill'
import { SYNTH_EXPECTED, buildSyntheticFixture } from '../../scripts/s9-5/t3-synth'
import { computeIctDayBounds } from '@/lib/events/attendance-summary'
import { flipCompletedInstances } from '@/lib/events/attendance-summary.impl'

const DB_CONTAINER = 'supabase_db_project37-rewrite'
const TRIGGER = 's9_5_t3_attendance_backfill'
const id = (n: number) => `95950030-0000-4000-8000-${String(n).padStart(12, '0')}`
const ADMIN = id(1)
const CHECKER = id(2)
const P = [id(10), id(11), id(12), id(13), id(14), id(15)]
const PDEL = id(19)
const FRI = id(30)
const AUG = id(31)
const SEP = id(32)
const STRAY = id(33)
const PRE_AUG_P3 = id(40)   // app check-in on Aug for p3 (also in the Aug plan)
const PRE_AUG_P4 = id(41)   // app check-in on Aug for p4 (not in the Aug plan)
const PRE_SEP_P0 = id(42)   // attendance outside the window
const EVENT_NAME = 'S95T3 Rehearsal Friday'
const EVENT_NAME_ID = 'S95T3 Jumat Latihan'
const META: Meta = { mapping_sha256: 'a'.repeat(64), workbook_sha256: 'b'.repeat(64), generator_commit: 'c'.repeat(40), generator_dirty: false }

const header: EnvHeader = {
  event: { id: FRI, name: EVENT_NAME, event_type: 'friday_monthly', recurrence_rule: 'FREQ=MONTHLY;BYDAY=2FR', active: false },
  aug_instance: { id: AUG },
  actor: ADMIN,
}
const template = readFileSync(TEMPLATE_PATH, 'utf8')
const list = (ids: string[]) => ids.map((x) => `'${x}'`).join(',')

function psql(sql: string): { code: number; out: string; err: string } {
  const r = spawnSync('docker', ['exec', '-i', DB_CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres',
    '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' })
  if (r.error) throw r.error
  return { code: r.status ?? -1, out: r.stdout.trim(), err: r.stderr.trim() }
}
function q(sql: string): string {
  const r = psql(sql)
  if (r.code !== 0) throw new Error(`query failed: ${r.err}`)
  return r.out
}

type Result = {
  mode: Mode; read_only: boolean; instances_created: number; expected: number; inserted: number
  already_present: number; audit_rows: number
  per_month: Array<{ month: string; instance_id: string | null; instance_created: boolean; expected: number; inserted: number; already_present: number }>
}
function run(sql: string): { code: number; result: Result | null; err: string } {
  const r = psql(sql)
  const line = r.out.split('\n').filter(Boolean).pop()
  return { code: r.code, result: r.code === 0 && line ? (JSON.parse(line) as Result) : null, err: r.err }
}

function fingerprint() {
  const [instances, attendance, backfill, audit, preAug, preSep] = q(`
    SELECT (SELECT count(*) FROM event_instances WHERE event_id = '${FRI}'),
           (SELECT count(*) FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id WHERE ei.event_id = '${FRI}'),
           (SELECT count(*) FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id WHERE ei.event_id = '${FRI}' AND a.source = 'backfill'),
           (SELECT count(*) FROM audit_log WHERE details_json->>'trigger' = '${TRIGGER}' AND entity_id = '${FRI}'),
           (SELECT string_agg(concat_ws('/', id, checked_in_at, checked_in_by, source), ';' ORDER BY id) FROM attendance WHERE id IN ('${PRE_AUG_P3}', '${PRE_AUG_P4}')),
           (SELECT concat_ws('/', id, event_instance_id, checked_in_at, checked_in_by, source) FROM attendance WHERE id = '${PRE_SEP_P0}');
  `).split('|')
  return { instances: Number(instances), attendance: Number(attendance), backfill: Number(backfill), audit: Number(audit), preAug, preSep }
}

function cleanup() {
  q(`
    DELETE FROM audit_log WHERE details_json->>'trigger' = '${TRIGGER}' AND entity_id = '${FRI}';
    DELETE FROM events WHERE id = '${FRI}';
    DELETE FROM people WHERE id IN (${list([...P, PDEL])});
    DELETE FROM app_users WHERE id IN ('${ADMIN}', '${CHECKER}');
  `)
}

let fixture: { workbook: Buffer; mapping: Mapping }
let people: PersonFlags[]
let plan: Plan
let SEED: ReturnType<typeof fingerprint>
let admin: SupabaseClient

const planFor = (mapping: Mapping, snapshot: PersonFlags[]) =>
  buildPlan(mapping, readWorkbookRows(fixture.workbook, mapping.attendees.flatMap((a) => a.rows.map((r) => r.row))), snapshot)
const sqlFor = (mode: Mode, p: Plan = plan, h: EnvHeader = header) => renderSql(template, 'local', mode, h, p, META)

beforeAll(() => {
  admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  cleanup()
  q(`
    INSERT INTO app_users (id, email, full_name, role, active) VALUES
      ('${ADMIN}',   's95t3-admin@test.invalid',   '[SYNTH] S95T3 admin',   'admin',     true),
      ('${CHECKER}', 's95t3-checker@test.invalid', '[SYNTH] S95T3 checker', 'organizer', true);
    INSERT INTO people (id, phone_e164, full_name, nickname) VALUES
      ${[...P, PDEL].map((p, i) => `('${p}', '+6299900953${String(i).padStart(2, '0')}', '[SYNTH] S95T3 person ${i}', 'synth${i}')`).join(',\n      ')};
    UPDATE people SET deleted_at = now() WHERE id = '${PDEL}';
    INSERT INTO events (id, name, name_id, event_type, start_date, start_time, duration_min, recurrence_rule, active, created_by)
      VALUES ('${FRI}', '${EVENT_NAME}', '${EVENT_NAME_ID}', 'friday_monthly', '2026-08-14', '18:00', 120, 'FREQ=MONTHLY;BYDAY=2FR', false, '${ADMIN}');
    INSERT INTO event_instances (id, event_id, scheduled_at, event_name_snapshot, event_name_snapshot_id, status) VALUES
      ('${AUG}', '${FRI}', TIMESTAMPTZ '2026-08-14 18:00:00+07', '${EVENT_NAME}', '${EVENT_NAME_ID}', 'completed'),
      ('${SEP}', '${FRI}', TIMESTAMPTZ '2026-09-11 18:00:00+07', '${EVENT_NAME}', '${EVENT_NAME_ID}', 'completed');
    INSERT INTO attendance (id, event_instance_id, person_id, checked_in_at, checked_in_by, source) VALUES
      ('${PRE_AUG_P3}', '${AUG}', '${P[3]}', TIMESTAMPTZ '2026-08-14 17:40:00+07', '${CHECKER}', 'volunteer_checkin'),
      ('${PRE_AUG_P4}', '${AUG}', '${P[4]}', TIMESTAMPTZ '2026-08-14 17:45:00+07', '${CHECKER}', 'volunteer_checkin'),
      ('${PRE_SEP_P0}', '${SEP}', '${P[0]}', TIMESTAMPTZ '2026-09-11 18:05:00+07', '${CHECKER}', 'volunteer_checkin');
  `)
  fixture = buildSyntheticFixture(P)
  people = [...P.map((p) => ({ id: p, is_deleted: false, is_anonymized: false })), { id: PDEL, is_deleted: true, is_anonymized: false }]
  plan = planFor(fixture.mapping, people)
  SEED = fingerprint()
}, 30_000)

afterAll(() => {
  cleanup()
  const residue = q(`SELECT (SELECT count(*) FROM events WHERE id = '${FRI}') + (SELECT count(*) FROM people WHERE id IN (${list([...P, PDEL])}))
                    + (SELECT count(*) FROM app_users WHERE id IN ('${ADMIN}', '${CHECKER}'))
                    + (SELECT count(*) FROM audit_log WHERE details_json->>'trigger' = '${TRIGGER}' AND entity_id = '${FRI}')`)
  expect(residue).toBe('0')
})

describe('S9.5-T3 generator (synthetic workbook)', () => {
  it('phone util is trustworthy under this runtime', () => {
    expect(() => assertPhoneUtilTrustworthy()).not.toThrow()
  })

  it('plan: P≥1 only, P=2 once, duplicates merged, Sep excluded, SKIP dropped', () => {
    for (const m of MONTHS) {
      expect(plan.months.find((x) => x.month === m)?.persons).toEqual(SYNTH_EXPECTED[m].map((i) => P[i]).sort())
      expect(plan.months.find((x) => x.month === m)?.date).toBe(MONTH_DATES[m])
    }
    expect(plan.stats).toMatchObject({ attendees_total: 8, attendees_mapped: 7, attendees_skipped: 1, persons: 6, persons_with_multiple_attendees: 1, excluded_outside_window: 1 })
    expect(plan.months.reduce((s, m) => s + m.persons.length, 0)).toBe(16)
  })

  it('render is deterministic and carries no names or phones', () => {
    const a = sqlFor('apply'); const b = sqlFor('apply')
    expect(a).toBe(b)
    expect(a).not.toMatch(/SYNTH|\+62|0899/)
    expect(a).toMatch(/^BEGIN;$/m); expect(a).toMatch(/^COMMIT;$/m)
    expect(sqlFor('preview')).toMatch(/^BEGIN READ ONLY;$/m)
    expect(sqlFor('dry-run')).toMatch(/^ROLLBACK;$/m)
  })

  it('rejects a soft-deleted person in the snapshot', () => {
    const m: Mapping = structuredClone(fixture.mapping)
    m.attendees.find((a) => a.key === 'S08')!.person_id = PDEL
    expect(() => planFor(m, people)).toThrow(/soft-deleted or anonymized/)
  })

  it('rejects a mapping row that disagrees with the workbook', () => {
    const m: Mapping = structuredClone(fixture.mapping)
    m.attendees[0].rows[0].p = 0
    expect(() => planFor(m, people)).toThrow(/absensi mismatch/)
  })

  it('refuses to render without an actor', () => {
    expect(() => sqlFor('apply', plan, { ...header, actor: null })).toThrow(/actor/)
  })
})

describe('S9.5-T3 SQL against local Docker', () => {
  it('Aug instance missing → abort, zero writes', () => {
    const r = run(sqlFor('apply', plan, { ...header, aug_instance: { id: id(999) } }))
    expect(r.code).not.toBe(0)
    expect(r.err).toMatch(/Aug instance .* not found/)
    expect(fingerprint()).toEqual(SEED)
  })

  it('soft-deleted mapped person at run time → abort, zero writes', () => {
    const m: Mapping = structuredClone(fixture.mapping)
    m.attendees.find((a) => a.key === 'S08')!.person_id = PDEL
    const stale = people.map((p) => (p.id === PDEL ? { ...p, is_deleted: false } : p))   // snapshot taken before the delete
    const r = run(sqlFor('apply', planFor(m, stale)))
    expect(r.code).not.toBe(0)
    expect(r.err).toMatch(/soft-deleted or anonymized/)
    expect(fingerprint()).toEqual(SEED)
  })

  it('stray instance of the event inside Jan–Aug → abort, zero writes', () => {
    q(`INSERT INTO event_instances (id, event_id, scheduled_at, event_name_snapshot, status)
         VALUES ('${STRAY}', '${FRI}', TIMESTAMPTZ '2026-03-14 18:00:00+07', '${EVENT_NAME}', 'scheduled')`)
    try {
      const r = run(sqlFor('apply'))
      expect(r.code).not.toBe(0)
      expect(r.err).toMatch(/unexpected instance/)
    } finally {
      q(`DELETE FROM event_instances WHERE id = '${STRAY}'`)
    }
    expect(fingerprint()).toEqual(SEED)
  })

  it('preview (READ ONLY): counts, no writes', () => {
    const r = run(sqlFor('preview'))
    expect(r.code).toBe(0)
    expect(r.result).toMatchObject({ mode: 'preview', read_only: true, expected: 16, inserted: 15, already_present: 1, instances_created: 0, audit_rows: 0 })
    expect(fingerprint()).toEqual(SEED)
  })

  it('dry-run: full run inside the transaction, rolled back', () => {
    const r = run(sqlFor('dry-run'))
    expect(r.code).toBe(0)
    expect(r.result).toMatchObject({ mode: 'dry-run', read_only: false, expected: 16, inserted: 15, already_present: 1, instances_created: 7, audit_rows: 1 })
    expect(fingerprint()).toEqual(SEED)
  })

  it('apply: happy path', () => {
    const r = run(sqlFor('apply'))
    expect(r.code).toBe(0)
    expect(r.result).toMatchObject({ mode: 'apply', expected: 16, inserted: 15, already_present: 1, instances_created: 7, audit_rows: 1 })
    expect(r.result!.per_month.map((m) => `${m.month}:${m.expected}/${m.inserted}/${m.already_present}`))
      .toEqual(['Jan:2/2/0', 'Feb:2/2/0', 'Mar:2/2/0', 'Apr:2/2/0', 'May:1/1/0', 'Jun:2/2/0', 'Jul:2/2/0', 'Aug:3/2/1'])

    // 7 new instances: completed, 18:00 WIB on the fixed dates, snapshot names from the event
    const inst = q(`SELECT string_agg(concat_ws('/', to_char(scheduled_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD HH24:MI'), status, event_name_snapshot, event_name_snapshot_id), ';' ORDER BY scheduled_at)
                      FROM event_instances WHERE event_id = '${FRI}' AND id NOT IN ('${AUG}', '${SEP}')`)
    expect(inst.split(';')).toEqual(MONTHS.filter((m) => m !== 'Aug').map((m) => `${MONTH_DATES[m]} 18:00/completed/${EVENT_NAME}/${EVENT_NAME_ID}`))

    // every backfilled row: checked_in_at = scheduled_at, source backfill, by the actor, Jan–Aug only
    const bad = q(`SELECT count(*) FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
                    WHERE a.source = 'backfill' AND a.person_id IN (${list(P)})
                      AND (a.checked_in_at <> ei.scheduled_at OR a.checked_in_by <> '${ADMIN}' OR ei.event_id <> '${FRI}'
                           OR ei.scheduled_at < TIMESTAMPTZ '2026-01-01 00:00+07' OR ei.scheduled_at >= TIMESTAMPTZ '2026-09-01 00:00+07')`)
    expect(bad).toBe('0')
    const f = fingerprint()
    expect(f.backfill).toBe(15)
    expect(f.instances).toBe(SEED.instances + 7)
    // existing app check-ins on Aug (and the Sep row) unchanged
    expect(f.preAug).toBe(SEED.preAug)
    expect(f.preSep).toBe(SEED.preSep)

    const audit = JSON.parse(q(`SELECT jsonb_build_object('actor', actor_user_id, 'action', action, 'entity_type', entity_type, 'd', details_json)
                                 FROM audit_log WHERE details_json->>'trigger' = '${TRIGGER}' AND entity_id = '${FRI}'`))
    expect(audit).toMatchObject({ actor: ADMIN, action: 'attendance.backfill', entity_type: 'event' })
    expect(audit.d).toMatchObject({ inserted: 15, already_present: 1, expected: 16, instances_created: 7, mapping_sha256: META.mapping_sha256, generator_commit: META.generator_commit })
    expect(audit.d.per_month).toHaveLength(8)
  })

  it('re-run: 0 inserts, already_present = expected, no new audit row', () => {
    const before = fingerprint()
    const r = run(sqlFor('apply'))
    expect(r.code).toBe(0)
    expect(r.result).toMatchObject({ expected: 16, inserted: 0, already_present: 16, instances_created: 0, audit_rows: 0 })
    expect(fingerprint()).toEqual(before)
  })

  it('Telegram summary query for today returns none of the backfilled rows', async () => {
    const { startUtc, endUtc } = computeIctDayBounds(new Date())
    const { data, error } = await admin
      .from('attendance_summary')
      .select('attendance_id, source, event_instance_id')
      .gte('checked_in_at', startUtc.toISOString())
      .lt('checked_in_at', endUtc.toISOString())
    expect(error).toBeNull()
    const ours = (data ?? []).filter((r) => r.source === 'backfill' || r.event_instance_id === AUG)
    expect(ours).toEqual([])
  })

  it('completion flip ignores the backfilled completed instances', async () => {
    const before = q(`SELECT string_agg(id || ':' || status, ',' ORDER BY id) FROM event_instances WHERE event_id = '${FRI}'`)
    await flipCompletedInstances(admin, new Date())
    const after = q(`SELECT string_agg(id || ':' || status, ',' ORDER BY id) FROM event_instances WHERE event_id = '${FRI}'`)
    expect(after).toBe(before)
    expect(after.split(',').every((x) => x.endsWith(':completed'))).toBe(true)
  })
})
