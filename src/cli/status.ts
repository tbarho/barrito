import pc from 'picocolors'
import { parseArgs } from 'node:util'
import { paths } from '../paths.ts'
import { glyphs } from '../glyphs.ts'
import * as catalog from '../catalog.ts'
import { check, select } from '../models.ts'
import { read as readSettings } from '../settings.ts'
import { authStatus, formatLoginExpiry, type ClaudeAuth } from '../claude.ts'
import { auth, codexOf, readQuota } from '../codex.ts'
import { home } from '../paths.ts'
import { realBin } from '../harnesses.ts'
import type { Caveman, CatalogModel, CodexQuota, CodexWindow, ClaudeSettings, CommandCtx, Config, FetchJson, StatusData, StatusTransforms, TierSnapshot } from '../types.ts'

export const port = (config: Config | null): number => Number(process.env.BARRITO_PORT ?? config?.port ?? 4141)
export const base = (config: Config | null): string => `http://127.0.0.1:${port(config)}`

// resolve null on timeout/refusal/non-2xx; a hanging fetch still loses the race
export const fetchJson = async (url: string, { timeout = 1000, fetch: f = fetch }: { timeout?: number; fetch?: FetchJson } = {}): Promise<unknown> => {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeout)
  const lose = new Promise<null>((done) => ac.signal.addEventListener('abort', () => done(null)))
  try {
    const res = await Promise.race([f(url, { signal: ac.signal }), lose])
    if (!res || !res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// → { status, data? } | null (unreachable); data is the parsed JSON of a 2xx response
export const postJson = async (url: string, body: unknown, { timeout = 3000, fetch: f = fetch, headers = {} }: { timeout?: number; fetch?: FetchJson; headers?: Record<string, string> } = {}): Promise<{ status: number; data?: unknown } | null> => {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeout)
  const lose = new Promise<null>((done) => ac.signal.addEventListener('abort', () => done(null)))
  try {
    const res = await Promise.race([
      f(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: ac.signal,
      }),
      lose,
    ])
    if (!res) return null
    if (!res.ok) return { status: res.status ?? 0 }
    let data: unknown
    try {
      data = await res.json()
    } catch {
      return null
    }
    return { status: res.status ?? 200, data }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export const hhmm = (t: number): string => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const pct = (v: number | null | undefined): string => v == null ? '—' : `${Math.round(v * 100)}%`
const short = (model: string): string => catalog.bare(model).split('/').pop() ?? ''

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

const CAVEMAN = ['off', 'lite', 'full', 'ultra']

// /status JSON → StatusData; null when it isn't an object
export const parse = (v: unknown): StatusData | null => {
  if (!isObj(v)) return null
  const spend = Object.fromEntries(Object.entries(isObj(v.spend) ? v.spend : {})
    .flatMap(([id, amount]) => typeof amount === 'number' ? [[id, amount] as const] : []))
  const transforms = Object.fromEntries(Object.entries(isObj(v.transforms) ? v.transforms : {})
    .flatMap(([id, t]) => {
      if (!isObj(t) || !isObj(t.state)) return []
      const st = t.state
      const caveman = typeof st.caveman === 'string' && CAVEMAN.includes(st.caveman) ? (st.caveman as Caveman) : 'off'
      return [[id, {
        state: { rtk: st.rtk === true, caveman },
        saved: num(t.saved) ?? 0,
        compressed: num(t.compressed) ?? 0,
      }] as [string, StatusTransforms]]
    }))
  // an older router sends no codex block: paid Codex spend is unknown there, not zero
  const codex = isObj(v.codex)
    ? Object.fromEntries(Object.entries(v.codex).flatMap(([id, c]) => isObj(c) && num(c.gatewayToday) !== null ? [[id, { gatewayToday: num(c.gatewayToday)! }]] : []))
    : undefined
  return {
    pid: num(v.pid),
    uptime: num(v.uptime),
    identities: isObj(v.identities) ? v.identities as Record<string, Partial<TierSnapshot>> : {},
    spend,
    transforms,
    rtk: v.rtk === true,
    ...(codex && { codex }),
  }
}

const LOGIN = { chatgpt: 'ready', none: 'not logged in', apikey: 'API key (blocked)', unknown: 'unknown (blocked)' } as const

const span = (m: number | null, slot: string): string =>
  m === null ? slot : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`

// QUOTA cell: `5h 5% · 7d 3%`, one window if only one exists, unknown when nothing was read
export const cellQuota = (q: CodexQuota | null | undefined): string => {
  const w = ([[q?.primary, '5h'], [q?.secondary, '7d']] as [CodexWindow | null | undefined, string][])
    .flatMap(([x, slot]) => x ? [`${span(x.windowDurationMins, slot)} ${Math.round(x.usedPercent)}%`] : [])
  return w.length ? w.join(' · ') : 'unknown'
}

// live quota for logged-in ChatGPT identities only; never spawns the managed shim
export const codexQuotas = async (
  config: Config,
  { read, pathEnv, timeoutMs }: { read?: (f: string) => string; pathEnv?: string; timeoutMs?: number } = {},
): Promise<Record<string, CodexQuota | null>> => {
  const bin = realBin('codex', { path: pathEnv })
  const live = Object.entries(config.identities)
    .map(([id, i]) => [id, codexOf({ ...i, id })] as const)
    .filter(([, c]) => c.mode !== 'disabled' && auth(c.home, read).mode === 'chatgpt')
  return Object.fromEntries(await Promise.all(live.map(async ([id, c]) => [id, await readQuota(c.home, { bin, id, timeoutMs })] as const)))
}

export const claudeAuthMap = (
  config: Config,
  { pathEnv, claudeAuth }: { pathEnv?: string; claudeAuth?: (dir: string) => ClaudeAuth } = {},
): Record<string, ClaudeAuth> => {
  const bin = realBin('claude', { path: pathEnv })
  const check = claudeAuth ?? ((dir: string) => authStatus(dir, { home: home(), bin }))
  return Object.fromEntries(
    Object.entries(config.identities)
      .flatMap(([id, i]) => i.claude_config_dir ? [[id, check(i.claude_config_dir)] as const] : []),
  )
}

export const claudeTable = (config: Config, auths: Record<string, ClaudeAuth>): string[] => {
  const entries = Object.entries(config.identities).filter(([, i]) => i.claude_config_dir)
  if (!entries.length) return []
  const head = ['IDENTITY', 'CLAUDE LOGIN', 'EXPIRES']
  const rows = entries.map(([id]) => {
    const a = auths[id]
    return [id, a?.loggedIn ? 'logged in' : 'not logged in', a?.loggedIn ? formatLoginExpiry(a.loginExpiresAt ?? null) : '—']
  })
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)) + 3)
  const row = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('').trimEnd()
  return ['', 'CLAUDE', row(head), ...rows.map(row)]
}

// CODEX section: login is read locally (works with the router stopped); quota is live or unknown, never guessed
export const codexTable = (config: Config, data: StatusData | null, { read, quotas = {} }: { read?: (f: string) => string; quotas?: Record<string, CodexQuota | null> } = {}): string[] => {
  const head = ['IDENTITY', 'PROVIDER', 'LOGIN', 'QUOTA', 'GATEWAY', 'API TODAY']
  const entries = Object.entries(config.identities).map(([id, identity]) => [id, codexOf({ ...identity, id })] as const)
  const rows = entries.map(([id, c]) => {
    const off = c.mode === 'disabled'
    const today = data?.codex?.[id]?.gatewayToday
    return [
      id,
      off ? 'disabled' : 'ChatGPT',
      off ? '—' : LOGIN[auth(c.home, read).mode],
      off ? '—' : cellQuota(quotas[id]),
      c.allow_gateway ? `$${c.daily_gateway_usd.toFixed(2)}/day` : 'disabled',
      today === undefined ? '—' : `$${today.toFixed(2)}`,
    ]
  })
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)) + 3)
  const row = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('').trimEnd()
  const lacking = entries.some(([id, c]) => c.mode !== 'disabled' && cellQuota(quotas[id]) === 'unknown')
  return ['', 'CODEX', row(head), ...rows.map(row), ...(lacking ? ['', 'Native subscription quota is available inside Codex.'] : [])]
}

const showCodex = (config: Config, pathEnv?: string): boolean =>
  Object.values(config.identities).some((i) => i.codex) || realBin('codex', { path: pathEnv }) !== null

export const bytes = (n: number): string =>
  n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)}kB` : `${(n / 1024 / 1024).toFixed(1)}MB`

// TRANSFORMS cell: rtk · cave:<level> (parts that are off omitted) plus bytes saved today
export const cellTransforms = (t: StatusTransforms | undefined): string => {
  if (!t) return '—'
  const parts = [t.state.rtk ? 'rtk' : '', t.state.caveman !== 'off' ? `cave:${t.state.caveman}` : '']
    .filter(Boolean)
  if (t.saved > 0) parts.push(`${bytes(t.saved)} saved`)
  return parts.length ? parts.join(' · ') : '—'
}

const ids = (config: { identities?: Record<string, unknown> } | null, data: StatusData | null): string[] => [
  ...Object.keys(config?.identities ?? {}),
  ...Object.keys(data?.identities ?? {}).filter((id) => !config?.identities?.[id]),
]

type Paint = Pick<ReturnType<typeof pc.createColors>, 'dim' | 'green' | 'yellow'>

// columns keep their classic widths and grow for longer cells, so every row stays aligned;
// paint colors after padding (max green, fallback yellow, header dim) — plain by default
export const table = (
  config: { identities?: Record<string, unknown> } | null,
  data: StatusData | null,
  paint: Paint = pc.createColors(false),
): string[] => {
  const head = ['IDENTITY', 'TIER', 'MAX 5H', 'MAX 7D', 'RESETS', 'API TODAY', 'TRANSFORMS']
  const min = [11, 14, 9, 9, 9, 11, 0]
  const rows = ids(config, data).map((id) => {
    const s = data?.identities?.[id]
    const max = !s || s.tier === 'max' || s.pin === 'max'
    return {
      max,
      cells: [
        id,
        max ? 'max' : `${glyphs.warn} ${short(s.model ?? '')}`,
        pct(s?.util5h),
        pct(s?.util7d),
        s?.resetAt ? hhmm(s.resetAt) : '—',
        `$${Number(data?.spend?.[id] ?? 0).toFixed(2)}`,
        cellTransforms(data?.transforms?.[id]),
      ],
    }
  })
  const widths = min.map((w, i) => i === min.length - 1 ? 0 : Math.max(w, ...[head, ...rows.map((r) => r.cells)].map((c) => (c[i] ?? '').length + 2)))
  const line = (cells: string[], color: (cell: string, i: number) => string): string =>
    cells.map((cell, i) => color(cell.padEnd(widths[i] ?? 0), i)).join('').trimEnd()
  return [
    line(head, (cell) => paint.dim(cell)),
    ...rows.map((r) => line(r.cells, (cell, i) => i !== 1 ? cell : r.max ? paint.green(cell) : paint.yellow(cell))),
  ]
}

// unconfirmed 429s passed through to Claude Code's own backoff — visible so burst patterns show
export const throttles = (config: { identities?: Record<string, unknown> } | null, data: StatusData | null): string[] =>
  ids(config, data).flatMap((id) => {
    const n = num(data?.identities?.[id]?.throttled429Today) ?? 0
    return n > 0 ? [`${id}: ${n} throttled 429${n > 1 ? 's' : ''} passed to Claude Code today`] : []
  })

// GFM cell-safe: pipes and backticks would break the table, newlines break the row
const cell = (s: string): string => s.replaceAll('|', '\\|').replaceAll('`', '\\`').replace(/[\r\n]+/g, ' ')

// GitHub-flavored step summary: table plus a loud line per identity on the fallback chain
export const markdown = (config: { identities?: Record<string, unknown> } | null, data: StatusData | null): string[] => {
  const row = (id: string): string => {
    const s = data?.identities?.[id]
    const tier = !s || s.tier === 'max' || s.pin === 'max' ? 'max' : short(s.model ?? '')
    return `| ${cell(id)} | ${cell(tier)} | ${pct(s?.util5h)} | ${pct(s?.util7d)} | ${s?.resetAt ? hhmm(s.resetAt) : '—'} | $${Number(data?.spend?.[id] ?? 0).toFixed(2)} | ${cell(cellTransforms(data?.transforms?.[id]))} |`
  }
  const fell = (id: string): string => {
    const s = data?.identities?.[id]
    return `${glyphs.warn} ${cell(id)} fell back to ${cell(short(s?.model ?? ''))} (${cell(s?.reason ?? 'fallback')})`
  }
  return [
    '| Identity | Tier | Max 5h | Max 7d | Resets | API today | Transforms |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...ids(config, data).map(row),
    ...ids(config, data).filter((id) => data?.identities?.[id]?.tier === 'fallback').map(fell),
    ...throttles(config, data).map(cell),
  ]
}

// configured models that left the catalog, and catalog models the picker hasn't seen yet
export const nudges = (
  config: Config | null,
  models: CatalogModel[] | null,
  { read = readSettings }: { read?: (dir: string) => ClaudeSettings } = {},
): { missing: string[]; fresh: string[] } => {
  if (!models || !config) return { missing: [], fresh: [] }
  const missing = check(config, models)
  const dir = Object.values(config?.identities ?? {})[0]?.claude_config_dir
  const opts = dir ? (read(dir)?.modelPicker?.options ?? []) : []
  const have = new Set(opts.map((o) => catalog.bare(o.model)))
  const fresh = select(models, config?.models ?? {})
    .filter((m) => !have.has(catalog.bare(m.id)))
    .map((m) => m.id)
  return { missing, fresh }
}

export default async (argv: string[], ctx: CommandCtx, { pathEnv = process.env.PATH, claudeAuth }: { pathEnv?: string; claudeAuth?: (dir: string) => ClaudeAuth } = {}): Promise<void> => {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' }, markdown: { type: 'boolean' } } })
  const auths = claudeAuthMap(ctx.config, { pathEnv, claudeAuth })
  const data = await fetchJson(`${base(ctx.config)}/status`)
  if (!data) {
    if (values.markdown) return ctx.print('> barrito: router not running')
    console.error('router not running — barrito doctor')
    if (!values.json) {
      claudeTable(ctx.config, auths).forEach((line) => ctx.print(line))
      if (showCodex(ctx.config, pathEnv)) codexTable(ctx.config, null, { quotas: await codexQuotas(ctx.config, { pathEnv }) }).forEach((line) => ctx.print(line))
    }
    return ctx.exit(1)
  }
  if (values.json) return ctx.print(JSON.stringify(data, null, 2))
  if (values.markdown) return markdown(ctx.config, parse(data)).forEach((line) => ctx.print(line))

  table(ctx.config, parse(data), pc).forEach((line) => ctx.print(line))
  throttles(ctx.config, parse(data)).forEach((line) => ctx.print(pc.dim(line)))
  claudeTable(ctx.config, auths).forEach((line) => ctx.print(line))
  if (showCodex(ctx.config, pathEnv)) codexTable(ctx.config, parse(data), { quotas: await codexQuotas(ctx.config, { pathEnv }) }).forEach((line) => ctx.print(line))

  const models = catalog.cached({ statePath: paths.state })
  if (!models) return
  const { missing, fresh } = nudges(ctx.config, models)
  if (missing.length) ctx.print(`${pc.yellow('!')} ${missing.length} configured model${missing.length > 1 ? 's' : ''} missing from the gateway catalog → barrito doctor`)
  if (fresh.length) ctx.print(`${pc.yellow('!')} ${fresh.length} new gateway models match your rules → barrito models sync`)
}
