/**
 * S9.5-T3 — synthetic fixture for the backfill generator: a 'Form responses 1'
 * workbook + a version-2 mapping over SIX given person ids. Synthetic only:
 * '[SYNTH]' names and 0899-9009-50xx phones. Used by the local Docker test
 * (tests/integration/s9-5-t3-backfill.test.ts) and the staging rehearsal.
 *
 *   node scripts/.build/t3/scripts/s9-5/t3-synth.js --persons <6 comma-separated uuids> --out-dir <dir>
 *
 * Expected plan (persons index p0..p5), 16 (person, month) rows:
 *   Jan p0 p1 · Feb p0 p2 · Mar p1 p5 · Apr p2 p5 · May p1 · Jun p1 p4 · Jul p1 p2 · Aug p0 p1 p3
 * Exercised: P=2 counts once; P=0 and blank are not attended; two rows of one
 * attendee in one month count once; two attendees → one person merge (p2: a
 * name-only + a phone attendee, overlapping in Feb); a SKIP attendee; a Sep
 * row that is excluded (outside the window).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as XLSX from 'xlsx'
import type { Mapping, MappingAttendee, Month } from './t3-backfill'

const LABEL: Record<Month | 'Sep', string> = {
  Jan: 'Januari 2026', Feb: 'Februari 2026', Mar: 'Maret 2026', Apr: 'April 2026', May: 'Mei 2026',
  Jun: 'Juni 2026', Jul: 'Juli 2026', Aug: 'Agustus 2026', Sep: 'September 2026',
}

type SynthAttendee = { key: string; person: number | null; phone: string | null; rows: Array<[Month | 'Sep', number | null]> }

const ATTENDEES: SynthAttendee[] = [
  { key: 'S01', person: 0, phone: '089990095001', rows: [['Jan', 1], ['Feb', 2], ['Mar', 0], ['Apr', null], ['Aug', 1]] },
  { key: 'S02', person: 1, phone: '089990095002', rows: [['Jan', 1], ['Mar', 1], ['May', 1], ['Jun', 1], ['Jul', 1], ['Aug', 1]] },
  { key: 'S03', person: 2, phone: null, rows: [['Feb', 1], ['Apr', 1], ['Sep', 1]] },
  { key: 'S04', person: 2, phone: '089990095004', rows: [['Feb', 1], ['Jul', 1]] },
  { key: 'S05', person: 3, phone: '089990095005', rows: [['Aug', 1]] },
  { key: 'S06', person: null, phone: '089990095006', rows: [['Jan', 1]] },
  { key: 'S07', person: 4, phone: '089990095007', rows: [['Jun', 2], ['Jun', 1]] },
  { key: 'S08', person: 5, phone: '089990095008', rows: [['Mar', 1], ['Apr', 1]] },
]

export const SYNTH_EXPECTED: Record<Month, number[]> = {
  Jan: [0, 1], Feb: [0, 2], Mar: [1, 5], Apr: [2, 5], May: [1], Jun: [1, 4], Jul: [1, 2], Aug: [0, 1, 3],
}

const e164 = (local: string): string => `+62${local.slice(1)}`

export function buildSyntheticFixture(persons: string[]): { workbook: Buffer; mapping: Mapping } {
  if (persons.length !== 6) throw new Error('buildSyntheticFixture needs exactly 6 person ids')
  const header = Array.from({ length: 16 }, (_, i) => `col${i}`)
  header[1] = 'Bulan'; header[10] = 'No HP'; header[15] = 'ABSENSI (1 / 0 )'
  const grid: Array<Array<string | number | null>> = [header]
  const attendees: MappingAttendee[] = []
  for (const a of ATTENDEES) {
    const rows: MappingAttendee['rows'] = []
    for (const [month, p] of a.rows) {
      const line: Array<string | number | null> = Array.from({ length: 16 }, () => null)
      line[1] = LABEL[month]
      line[2] = 'Hadir'
      line[3] = `[SYNTH] T3 ${a.key}`
      line[4] = `synth${a.key}`
      line[8] = `[SYNTH] T3 ${a.key}`
      line[10] = a.phone
      line[15] = p
      grid.push(line)
      rows.push({ row: grid.length, month, p })
    }
    const pid = a.person === null ? null : persons[a.person]
    attendees.push({
      key: a.key, tier: a.person === null ? 'T4' : 'T1', decision: pid ? 'OK' : 'SKIP',
      person_id: pid, phone_e164: a.phone ? e164(a.phone) : null, rows,
    })
  }
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(grid), 'Form responses 1')
  const workbook = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  return { workbook, mapping: { version: 2, attendees } }
}

function main(): void {
  const i = process.argv.indexOf('--persons'); const j = process.argv.indexOf('--out-dir')
  if (i < 0 || j < 0) throw new Error('usage: --persons <6 uuids, comma-separated> --out-dir <dir>')
  const persons = process.argv[i + 1].split(',').map((s) => s.trim())
  const dir = process.argv[j + 1]
  const { workbook, mapping } = buildSyntheticFixture(persons)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'synth-workbook.xlsx'), workbook)
  writeFileSync(path.join(dir, 'synth-mapping.json'), JSON.stringify(mapping, null, 1))
  console.log(`wrote ${path.join(dir, 'synth-workbook.xlsx')} and synth-mapping.json`)
}

if (typeof require !== 'undefined' && require.main === module) main()
