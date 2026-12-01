/**
 * S9.5-T3 — attendance backfill generator (Jan–Aug 2026, 2nd-Friday "Project Day").
 *
 * Reads a mapping JSON (attendee → person_id + source row indices; gitignored,
 * contains PII) and the source workbook, re-derives attended months from the
 * workbook itself (P ≥ 1; P = 2 counts once; P = 0 / blank = not attended),
 * merges attendees that resolve to the same person, and renders ONE deterministic
 * SQL file from scripts/s9-5/t3-backfill.template.sql. The SQL holds UUIDs, dates
 * and counts only — never a name or phone.
 *
 * NEVER run with tsx (libphonenumber-js/min fails silently there). Build + run:
 *   npx tsc -p scripts/s9-5/tsconfig.t3.json
 *   node scripts/.build/t3/scripts/s9-5/t3-backfill.js \
 *     --env staging|prod --mode preview|dry-run|apply \
 *     --mapping <mapping.json> --workbook <source.xlsx> --people <people.json> \
 *     [--actor <uuid>] [--out <file.sql>]
 * Default --out: scripts/.local-dumps/s9-5-t3/t3-backfill.<env>.<mode>.sql (gitignored).
 * Env headers (ids only) live in scripts/s9-5/t3-env.json.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { normalizePhone } from '../../lib/utils/phone'

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug'] as const
export type Month = (typeof MONTHS)[number]
/** 2nd Friday of each month, WIB. Must equal c_dates in the template. */
export const MONTH_DATES: Record<Month, string> = {
  Jan: '2026-01-09', Feb: '2026-02-13', Mar: '2026-03-13', Apr: '2026-04-10',
  May: '2026-05-08', Jun: '2026-06-12', Jul: '2026-07-10', Aug: '2026-08-14',
}
/** Column B labels of 'Form responses 1'. Months after Aug are recognised and excluded. */
export const MONTH_LABELS: Record<string, string> = {
  'Januari 2026': 'Jan', 'Februari 2026': 'Feb', 'Maret 2026': 'Mar', 'April 2026': 'Apr',
  'Mei 2026': 'May', 'Juni 2026': 'Jun', 'Juli 2026': 'Jul', 'Agustus 2026': 'Aug',
  'September 2026': 'Sep', 'Oktober 2026': 'Oct', 'November 2026': 'Nov', 'Desember 2026': 'Dec',
}
export const SHEET = 'Form responses 1'
const COL = { month: 1, phoneG: 6, phoneK: 10, absensi: 15 } as const
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function assertPhoneUtilTrustworthy(): void {
  const r = normalizePhone('081200090101', 'ID')
  if (!r.ok || r.e164 !== '+6281200090101') {
    throw new Error('normalizePhone untrustworthy under this runtime (tsx?) — refusing to proceed')
  }
}

// ── Inputs ────────────────────────────────────────────────────────────────────

export type MappingRow = { row: number; month: string; p: number | string | null }
export type MappingAttendee = {
  key: string
  tier: string
  decision: 'OK' | 'ID' | 'SKIP'
  person_id: string | null
  phone_e164: string | null
  rows: MappingRow[]
}
export type Mapping = { version: 2; attendees: MappingAttendee[] }
export type PersonFlags = { id: string; is_deleted: boolean; is_anonymized: boolean }

export type EnvHeader = {
  event: { id: string; name: string; event_type: string; recurrence_rule: string | null; active: boolean }
  aug_instance: { id: string }
  actor: string | null
}

export type WorkbookRow = { month: string | null; p: number | string | null; phone: string | null }

type Cell = string | number | boolean | Date | null | undefined
const cellStr = (v: Cell): string =>
  v === null || v === undefined || v instanceof Date ? '' : typeof v === 'number' ? String(Math.trunc(v)) : String(v).trim()

/** Reads only the rows the mapping references; 1-based sheet row numbers. */
export function readWorkbookRows(buf: Buffer, rowNumbers: number[]): Map<number, WorkbookRow> {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true })
  const ws = wb.Sheets[SHEET]
  if (!ws) throw new Error(`workbook has no sheet '${SHEET}'`)
  const grid = XLSX.utils.sheet_to_json<Cell[]>(ws, { header: 1, defval: null, raw: true })
  const out = new Map<number, WorkbookRow>()
  for (const n of rowNumbers) {
    const r = grid[n - 1]
    if (!r) throw new Error(`workbook row ${n} does not exist`)
    const label = cellStr(r[COL.month])
    const pv = r[COL.absensi]
    let phone: string | null = null
    for (const raw of [cellStr(r[COL.phoneK]), cellStr(r[COL.phoneG])]) {
      if (!raw) continue
      const res = normalizePhone(raw, 'ID')
      if (res.ok) { phone = res.e164; break }
    }
    out.set(n, {
      month: MONTH_LABELS[label] ?? null,
      p: pv === null || pv === undefined ? null : typeof pv === 'number' ? pv : cellStr(pv),
      phone,
    })
  }
  return out
}

// ── Plan ──────────────────────────────────────────────────────────────────────

export type PlanMonth = { month: Month; date: string; persons: string[] }
export type Plan = {
  months: PlanMonth[]
  stats: {
    attendees_total: number
    attendees_mapped: number
    attendees_skipped: number
    persons: number
    persons_with_multiple_attendees: number
    attendee_months: number
    excluded_outside_window: number
    per_month: Record<Month, { attendees: number; persons: number }>
  }
}

const attended = (p: WorkbookRow['p']): boolean => typeof p === 'number' && p >= 1

/**
 * Validates the mapping against the workbook and the people snapshot, then builds
 * the per-month person sets. Throws on any inconsistency (nothing is guessed).
 */
export function buildPlan(mapping: Mapping, wbRows: Map<number, WorkbookRow>, people: PersonFlags[]): Plan {
  if (mapping.version !== 2 || !Array.isArray(mapping.attendees)) throw new Error('mapping: expected version 2')
  const flags = new Map(people.map((p) => [p.id, p]))
  const byMonth = new Map<Month, Set<string>>(MONTHS.map((m) => [m, new Set<string>()]))
  const attendeesPerMonth = new Map<Month, number>(MONTHS.map((m) => [m, 0]))
  const attendeesPerPerson = new Map<string, number>()
  const seenKeys = new Set<string>()
  const seenRows = new Set<number>()
  let mapped = 0
  let outside = 0

  for (const a of mapping.attendees) {
    if (seenKeys.has(a.key)) throw new Error(`mapping: duplicate attendee ${a.key}`)
    seenKeys.add(a.key)
    for (const r of a.rows) {
      if (seenRows.has(r.row)) throw new Error(`mapping: row ${r.row} claimed twice (${a.key})`)
      seenRows.add(r.row)
      const w = wbRows.get(r.row)
      if (!w) throw new Error(`${a.key}: workbook row ${r.row} not loaded`)
      if (w.month === null) throw new Error(`${a.key}: workbook row ${r.row} has an unknown month label`)
      if (w.month !== r.month) throw new Error(`${a.key}: row ${r.row} month mismatch (mapping vs workbook)`)
      if ((w.p ?? null) !== (r.p ?? null)) throw new Error(`${a.key}: row ${r.row} absensi mismatch (mapping vs workbook)`)
      if (a.phone_e164 && w.phone && w.phone !== a.phone_e164) throw new Error(`${a.key}: row ${r.row} phone does not match the attendee`)
    }
    if (a.person_id === null) {
      if (a.decision !== 'SKIP') throw new Error(`${a.key}: person_id null but decision ${a.decision}`)
      continue
    }
    if (a.decision === 'SKIP') throw new Error(`${a.key}: decision SKIP but person_id set`)
    if (!UUID_RE.test(a.person_id)) throw new Error(`${a.key}: person_id is not a lowercase uuid`)
    const f = flags.get(a.person_id)
    if (!f) throw new Error(`${a.key}: person ${a.person_id.slice(0, 8)} not in people snapshot`)
    if (f.is_deleted || f.is_anonymized) throw new Error(`${a.key}: person ${a.person_id.slice(0, 8)} is soft-deleted or anonymized`)
    mapped++
    attendeesPerPerson.set(a.person_id, (attendeesPerPerson.get(a.person_id) ?? 0) + 1)

    const months = new Set<string>()
    for (const r of a.rows) if (attended(wbRows.get(r.row)!.p)) months.add(wbRows.get(r.row)!.month!)
    for (const m of months) {
      if (!(MONTHS as readonly string[]).includes(m)) { outside++; continue }
      byMonth.get(m as Month)!.add(a.person_id)
      attendeesPerMonth.set(m as Month, attendeesPerMonth.get(m as Month)! + 1)
    }
  }

  const months: PlanMonth[] = MONTHS.map((m) => ({ month: m, date: MONTH_DATES[m], persons: [...byMonth.get(m)!].sort() }))
  const per_month = Object.fromEntries(MONTHS.map((m) => [m, { attendees: attendeesPerMonth.get(m)!, persons: byMonth.get(m)!.size }])) as Plan['stats']['per_month']
  return {
    months,
    stats: {
      attendees_total: mapping.attendees.length,
      attendees_mapped: mapped,
      attendees_skipped: mapping.attendees.length - mapped,
      persons: attendeesPerPerson.size,
      persons_with_multiple_attendees: [...attendeesPerPerson.values()].filter((n) => n > 1).length,
      attendee_months: [...attendeesPerMonth.values()].reduce((s, n) => s + n, 0),
      excluded_outside_window: outside,
      per_month,
    },
  }
}

// ── SQL ───────────────────────────────────────────────────────────────────────

export type Mode = 'preview' | 'dry-run' | 'apply'
export type Meta = { mapping_sha256: string; workbook_sha256: string; generator_commit: string; generator_dirty: boolean }

const TXN: Record<Mode, [string, string]> = {
  preview: ['BEGIN READ ONLY;', 'ROLLBACK;'],
  'dry-run': ['BEGIN;', 'ROLLBACK;'],
  apply: ['BEGIN;', 'COMMIT;'],
}
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`

export function validateHeader(env: string, h: EnvHeader, actor: string | null): asserts actor is string {
  const fail = (m: string): never => { throw new Error(`[${env}] header invalid: ${m}`) }
  if (!/^[a-z]+$/.test(env)) fail('env must be lowercase letters')
  if (!UUID_RE.test(h.event?.id ?? '')) fail('event.id')
  if (!h.event.name || !h.event.event_type) fail('event.name / event.event_type')
  if (typeof h.event.active !== 'boolean') fail('event.active')
  if (!UUID_RE.test(h.aug_instance?.id ?? '')) fail('aug_instance.id')
  if (!actor || !UUID_RE.test(actor)) fail('actor (checked_in_by) not set — pass --actor <uuid> or set it in t3-env.json')
}

export function renderSql(template: string, env: string, mode: Mode, header: EnvHeader, plan: Plan, meta: Meta): string {
  const actor = header.actor
  validateHeader(env, header, actor)
  if (!TXN[mode]) throw new Error(`unknown mode ${mode}`)
  const one = (marker: string): number => {
    const i = template.indexOf(marker)
    if (i < 0 || template.indexOf(marker, i + 1) >= 0) throw new Error(`template must contain ${marker} exactly once`)
    return i
  }
  one('-- @@TXN_BEGIN@@'); one('-- @@TXN_END@@')
  const hs = one('-- >>> HEADER'); const he = one('-- <<< HEADER')
  if (he < hs) throw new Error('template HEADER markers out of order')

  const total = plan.months.reduce((s, m) => s + m.persons.length, 0)
  const headerBlock = [
    '-- >>> HEADER',
    `-- env: ${env}   mode: ${mode}`,
    `-- event: ${header.event.id}  name=${JSON.stringify(header.event.name)}  type=${header.event.event_type}  active=${header.event.active}`,
    `-- aug instance: ${header.aug_instance.id}   actor (checked_in_by): ${actor}`,
    `-- mapping sha256: ${meta.mapping_sha256}`,
    `-- workbook sha256: ${meta.workbook_sha256}`,
    `-- generator commit: ${meta.generator_commit}${meta.generator_dirty ? ' (dirty)' : ''}`,
    `-- planned (person, month) rows: ${total}  — ${plan.months.map((m) => `${m.month} ${m.persons.length}`).join(', ')}`,
    `SET LOCAL s95t3.env = ${lit(env)};`,
    `SET LOCAL s95t3.mode = ${lit(mode)};`,
    `SET LOCAL s95t3.header = ${lit(JSON.stringify({ event: header.event, aug_instance: header.aug_instance, actor }))};`,
    `SET LOCAL s95t3.meta = ${lit(JSON.stringify(meta))};`,
    `SET LOCAL s95t3.plan = ${lit(JSON.stringify(plan.months))};`,
    '-- <<< HEADER',
  ].join('\n')

  const withHeader = template.slice(0, hs) + headerBlock + template.slice(he + '-- <<< HEADER'.length)
  return withHeader
    .replace('-- @@TXN_BEGIN@@', TXN[mode][0])
    .replace('-- @@TXN_END@@', TXN[mode][1])
}

// ── CLI ───────────────────────────────────────────────────────────────────────

export const sha256 = (buf: Buffer | string): string => createHash('sha256').update(buf).digest('hex')
export const TEMPLATE_PATH = 'scripts/s9-5/t3-backfill.template.sql'

function gitMeta(): { commit: string; dirty: boolean } {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['status', '--porcelain', '--', 'scripts/s9-5/t3-backfill.ts', TEMPLATE_PATH], { encoding: 'utf8' }).trim() !== ''
  return { commit, dirty }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function main(): void {
  assertPhoneUtilTrustworthy()
  console.log('[phone-util-guard] OK')
  const env = arg('env'); const mode = arg('mode') as Mode | undefined
  const mappingPath = arg('mapping'); const workbookPath = arg('workbook'); const peoplePath = arg('people')
  if (!env || !mode || !mappingPath || !workbookPath || !peoplePath) {
    throw new Error('usage: --env <env> --mode preview|dry-run|apply --mapping <json> --workbook <xlsx> --people <json> [--actor <uuid>] [--out <sql>]')
  }
  if (!existsSync(TEMPLATE_PATH)) throw new Error('run from the repo root')
  const envs = JSON.parse(readFileSync('scripts/s9-5/t3-env.json', 'utf8')) as Record<string, EnvHeader>
  const header = envs[env]
  if (!header) throw new Error(`no header for env ${env} in t3-env.json`)
  const actor = arg('actor') ?? header.actor

  const mappingBuf = readFileSync(mappingPath)
  const workbookBuf = readFileSync(workbookPath)
  const mapping = JSON.parse(mappingBuf.toString('utf8')) as Mapping
  const peopleRaw = JSON.parse(readFileSync(peoplePath, 'utf8')) as PersonFlags[] | { rows: PersonFlags[] }
  const people = Array.isArray(peopleRaw) ? peopleRaw : peopleRaw.rows
  const rowNumbers = mapping.attendees.flatMap((a) => a.rows.map((r) => r.row))
  const plan = buildPlan(mapping, readWorkbookRows(workbookBuf, rowNumbers), people)

  const git = gitMeta()
  const meta: Meta = {
    mapping_sha256: sha256(mappingBuf),
    workbook_sha256: sha256(workbookBuf),
    generator_commit: git.commit,
    generator_dirty: git.dirty,
  }
  const sql = renderSql(readFileSync(TEMPLATE_PATH, 'utf8'), env, mode, { ...header, actor }, plan, meta)
  const out = arg('out') ?? path.join('scripts/.local-dumps/s9-5-t3', `t3-backfill.${env}.${mode}.sql`)
  writeFileSync(out, sql)

  console.log(JSON.stringify({ env, mode, out, sql_sha256: sha256(sql), ...meta, stats: plan.stats }, null, 1))
}

if (typeof require !== 'undefined' && require.main === module) {
  try {
    main()
  } catch (e) {
    console.error(`FATAL: ${(e as Error).message}`)
    process.exit(1)
  }
}
