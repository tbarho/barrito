import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { create } from '../src/router/budget.ts'
import type { Ticket } from '../src/types.ts'

const dir = () => mkdtempSync(path.join(os.tmpdir(), 'barrito-budget-'))
const at = (iso: string) => () => new Date(iso).getTime()
const LIMIT = 2_000_000 // $2.00

test('concurrent reservations share one limit; the one that would exceed it is refused', () => {
  const b = create({ statePath: dir(), now: at('2026-12-21T12:00:00') })
  const a = b.reserve('personal', 900_000, LIMIT)
  const c = b.reserve('personal', 900_000, LIMIT)
  assert.equal(typeof a, 'object')
  assert.equal(typeof c, 'object')
  assert.equal(b.reserve('personal', 300_000, LIMIT), 'budget_exhausted')
  assert.equal(typeof b.reserve('work', 300_000, LIMIT), 'object') // identities never share a budget
  assert.deepEqual(b.today().personal, { spentMicros: 0, reservedMicros: 1_800_000, unknownRequests: 0 })
})

test('settle: known usage replaces the reservation; unknown usage keeps all of it as spent', () => {
  const b = create({ statePath: dir(), now: at('2026-12-21T12:00:00') })
  const a = b.reserve('personal', 900_000, LIMIT) as Ticket
  const c = b.reserve('personal', 900_000, LIMIT) as Ticket
  b.settle(a, 4200)
  b.settle(c, null)
  assert.deepEqual(b.today().personal, { spentMicros: 904_200, reservedMicros: 0, unknownRequests: 1 })
  assert.equal(b.reserve('personal', 1_100_000, LIMIT), 'budget_exhausted')
  assert.equal(typeof b.reserve('personal', 1_000_000, LIMIT), 'object')
})

test('codex-spend.json: version 1, integer micros; a restart turns open reservations into spent with unknown cost', () => {
  const statePath = dir()
  const now = at('2026-12-21T12:00:00')
  const b = create({ statePath, now })
  b.settle(b.reserve('personal', 500_000, LIMIT) as Ticket, 164_200)
  b.reserve('personal', 50_000, LIMIT) // router dies mid-request
  assert.deepEqual(JSON.parse(readFileSync(path.join(statePath, 'codex-spend.json'), 'utf8')), {
    version: 1,
    day: '2026-12-21',
    identities: { personal: { spentMicros: 164_200, reservedMicros: 50_000, unknownRequests: 0 } },
  })
  const again = create({ statePath, now })
  assert.deepEqual(again.today().personal, { spentMicros: 214_200, reservedMicros: 0, unknownRequests: 1 })
})

test('local midnight resets spend but keeps in-flight reservations', () => {
  let t = at('2026-12-21T23:59:00')()
  const b = create({ statePath: dir(), now: () => t })
  b.settle(b.reserve('personal', 1_000_000, LIMIT) as Ticket, 1_900_000)
  const open = b.reserve('personal', 100_000, LIMIT) as Ticket
  t = at('2026-12-22T00:01:00')()
  assert.deepEqual(b.today().personal, { spentMicros: 0, reservedMicros: 100_000, unknownRequests: 0 })
  b.settle(open, 10)
  assert.deepEqual(b.today().personal, { spentMicros: 10, reservedMicros: 0, unknownRequests: 0 })
})

test('fail closed: corrupt state, unwritable state and invalid amounts refuse every reservation', () => {
  const corrupt = dir()
  writeFileSync(path.join(corrupt, 'codex-spend.json'), '{"version":1,"day":"2026-12-21","identities":{"personal":{"spentMicros":"lots"}}}')
  assert.equal(create({ statePath: corrupt }).reserve('personal', 1, LIMIT), 'budget_unavailable')
  writeFileSync(path.join(corrupt, 'codex-spend.json'), 'not json')
  assert.equal(create({ statePath: corrupt }).reserve('personal', 1, LIMIT), 'budget_unavailable')

  const file = path.join(dir(), 'a-file')
  writeFileSync(file, '')
  const unwritable = create({ statePath: path.join(file, 'state') })
  assert.equal(unwritable.reserve('personal', 1, LIMIT), 'budget_unavailable')
  assert.deepEqual(unwritable.today(), {})

  const b = create({ statePath: dir() })
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(b.reserve('personal', bad, LIMIT), 'budget_unavailable')
  assert.equal(b.reserve('personal', 1, 0), 'budget_exhausted')
})

test('a save that fails after a good load breaks the budget and rolls the reservation back', { skip: process.getuid?.() === 0 }, () => {
  const ok = dir()
  const later = create({ statePath: ok })
  writeFileSync(path.join(ok, 'codex-spend.json.tmp'), '')
  chmodSync(ok, 0o500)
  try {
    assert.equal(later.reserve('personal', 1, LIMIT), 'budget_unavailable')
    assert.deepEqual(later.today().personal, { spentMicros: 0, reservedMicros: 0, unknownRequests: 0 })
  } finally {
    chmodSync(ok, 0o700)
  }
  assert.equal(later.reserve('personal', 1, LIMIT), 'budget_unavailable')
})
