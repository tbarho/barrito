import fs from 'node:fs'
import path from 'node:path'
import type { Budget, Clock, Tally, Ticket } from '../types.ts'

// codex-spend.json: per-identity paid Codex spend in millionths of a USD. Any load or
// save failure leaves the budget broken, and a broken budget refuses every reservation.
export const create = ({ statePath, now = Date.now }: { statePath: string; now?: Clock }): Budget => {
  const file = path.join(statePath, 'codex-spend.json')
  const day = (t: number): string => {
    const d = new Date(t)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

  let broken = false
  let state: { day: string; identities: Record<string, Tally> } = { day: day(now()), identities: {} }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; day?: unknown; identities?: Record<string, Partial<Tally>> }
    const ids = Object.entries(raw.identities ?? {})
    if (raw.version !== 1 || typeof raw.day !== 'string' || ids.some(([, t]) => !int(t.spentMicros) || !int(t.reservedMicros) || !int(t.unknownRequests))) throw new Error('corrupt')
    // reservations left by a previous router were never settled: keep them as spent, cost unknown
    if (raw.day === state.day) {
      state.identities = Object.fromEntries(ids.map(([id, t]) => [id, {
        spentMicros: t.spentMicros! + t.reservedMicros!,
        reservedMicros: 0,
        unknownRequests: t.unknownRequests! + (t.reservedMicros! > 0 ? 1 : 0),
      }]))
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') broken = true
  }

  const save = (): void => {
    fs.mkdirSync(statePath, { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...state }), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  // local-midnight rollover keeps in-flight reservations, drops yesterday's spend
  const roll = (): void => {
    const today = day(now())
    if (state.day === today) return
    state = {
      day: today,
      identities: Object.fromEntries(Object.entries(state.identities)
        .filter(([, t]) => t.reservedMicros > 0)
        .map(([id, t]) => [id, { spentMicros: 0, reservedMicros: t.reservedMicros, unknownRequests: 0 }])),
    }
  }

  const tally = (id: string): Tally => (state.identities[id] ??= { spentMicros: 0, reservedMicros: 0, unknownRequests: 0 })

  const reserve: Budget['reserve'] = (id, micros, limitMicros) => {
    if (broken || !int(micros) || !int(limitMicros)) return 'budget_unavailable'
    roll()
    const t = tally(id)
    if (t.spentMicros + t.reservedMicros + micros > limitMicros) return 'budget_exhausted'
    t.reservedMicros += micros
    try {
      save()
    } catch {
      t.reservedMicros -= micros
      broken = true
      return 'budget_unavailable'
    }
    return { id, micros }
  }

  // null = usage unknown: the whole reservation stays spent
  const settle = (ticket: Ticket, micros: number | null): void => {
    roll()
    const t = tally(ticket.id)
    t.reservedMicros = Math.max(0, t.reservedMicros - ticket.micros)
    t.spentMicros += micros === null ? ticket.micros : Math.ceil(micros)
    if (micros === null) t.unknownRequests++
    try { save() } catch { broken = true }
  }

  const today = (): Record<string, Tally> => {
    roll()
    return Object.fromEntries(Object.entries(state.identities).map(([id, t]) => [id, { ...t }]))
  }

  return { reserve, settle, today }
}
