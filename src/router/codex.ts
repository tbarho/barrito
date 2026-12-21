import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { body, fail, forward, json, line, meter, parse, reply } from './routes.ts'
import { hop, noKey } from './gateway.ts'
import { cost } from './spend.ts'
import type { Gate } from './gate.ts'
import type { Budget, Clock, CodexRouter, GatewayIdentity, Keys, Log, Price, RouterConfig, Spend, Upstreams, UpstreamResponse } from '../types.ts'

// shortcut: Codex sends no max_output_tokens, so reservations assume this cap; raise it if a model's replies outgrow it
const OUT_CAP = 32_000
const TTL = 12 * 3600e3

export const create = ({ secret, budget, prices, now = Date.now, ttl = TTL }: {
  secret: string
  budget: Budget
  prices: (model: string) => Price | null
  now?: Clock
  ttl?: number
}): CodexRouter => ({ secret, budget, prices, now, ttl, grants: new Map() })

interface Ctx {
  config: RouterConfig
  keys: Keys
  log: Log
  upstreams: Upstreams
  spend: Spend
  t0: number
  maxBody: number
  gate: Gate
  codex?: CodexRouter
}

// why an identity may not spend on paid Codex, or null when its config allows it
export const policy = (identity: GatewayIdentity | undefined): string | null => {
  const c = identity?.codex
  if (!identity) return 'unknown_identity'
  if (c?.mode === 'disabled') return 'disabled'
  if (c?.allow_gateway !== true) return 'gateway_disabled'
  if (!(typeof c.daily_gateway_usd === 'number' && c.daily_gateway_usd > 0)) return 'no_budget'
  if (!c.gateway_model) return 'no_model'
  return null
}

const priced = (p: Price | null): p is Price => !!p && [p.input, p.output, p.input_cache_read ?? p.input].every((n) => Number.isFinite(n) && n >= 0)

const control = (req: IncomingMessage, c: CodexRouter): boolean => {
  const got = Buffer.from(String(req.headers['x-barrito-control'] ?? ''))
  const want = Buffer.from(c.secret)
  return want.length > 0 && got.length === want.length && timingSafeEqual(got, want)
}

const usd = (micros: number): number => Math.round(micros) / 1e6

const remaining = (c: CodexRouter, id: string, limit: number): number => {
  const t = c.budget.today()[id]
  return Math.max(0, limit - usd((t?.spentMicros ?? 0) + (t?.reservedMicros ?? 0)))
}

// the router's own view of an identity's paid Codex config, so the CLI can spot a router running an older config
const seen = (identity: GatewayIdentity | undefined) => ({
  allow_gateway: identity?.codex?.allow_gateway === true,
  daily_gateway_usd: identity?.codex?.daily_gateway_usd ?? 0,
  gateway_model: identity?.codex?.gateway_model ?? null,
})

// the smallest reservation any request makes: the output cap at the model's price
const floor = (p: Price): number => Math.ceil(OUT_CAP * p.output * 1e6)

// budgets roll over at the router's local midnight
const reset = (now: number): string => {
  const d = new Date(now)
  d.setHours(24, 0, 0, 0)
  return d.toISOString()
}

const deny = (res: ServerResponse, ctx: Ctx, req: IncomingMessage, status: number, reason: string, message: string, id = '-', model = '-', extra: Record<string, unknown> = {}): void => {
  json(res, status, { type: 'error', error: { type: status === 402 ? 'insufficient_quota' : status === 404 ? 'not_found_error' : 'permission_error', message }, ...extra })
  line(ctx.log, ctx.t0, { id, method: req.method, path: (req.url ?? '').split('?')[0] ?? '', model, to: 'local', reason, status, extra: 'h=codex cost_usd=0.000000' })
}

// POST /codex/grant { identity } with x-barrito-control: a short-lived token bound to identity + model
export const grant = async (req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> => {
  const c = ctx.codex
  if (!c) return deny(res, ctx, req, 404, 'not_enabled', 'barrito: paid Codex routing is not enabled on this router')
  if (!control(req, c)) return deny(res, ctx, req, 403, 'no_control', 'barrito: Codex grants need the local control secret')
  const parsed = parse(await body(req, ctx.maxBody))
  const id = typeof parsed.identity === 'string' ? parsed.identity : ''
  const identity = ctx.config.identities[id]
  const why = policy(identity)
  const codex = seen(identity)
  if (why || !identity?.codex) return deny(res, ctx, req, 403, why ?? 'gateway_disabled', `barrito: paid Codex is not allowed for ${id || '-'} (${why})`, id || '-', '-', { codex })
  const model = identity.codex.gateway_model ?? ''
  const price = c.prices(model)
  if (!priced(price)) return deny(res, ctx, req, 403, 'price_unknown', `barrito: no valid Gateway price for ${model}; run barrito models sync`, id, model, { codex })
  const now = c.now()
  const limit = identity.codex.daily_gateway_usd ?? 0
  const left = remaining(c, id, limit)
  const min = floor(price)
  if (left * 1e6 < min) return deny(res, ctx, req, 402, 'budget_exhausted', `barrito: ${id} has $${left.toFixed(2)} of its $${limit.toFixed(2)}/day paid Codex budget left, below one request's minimum reservation of $${usd(min).toFixed(2)}; resets ${reset(now)}`, id, model, { codex })
  for (const [t, g] of c.grants) if (g.exp <= now) c.grants.delete(t)
  const token = randomBytes(24).toString('hex')
  c.grants.set(token, { id, model, exp: now + c.ttl })
  json(res, 200, { token, model, limit, remaining: left, expiresAt: now + c.ttl, codex })
  line(ctx.log, ctx.t0, { id, method: req.method, path: '/codex/grant', model, to: 'local', reason: 'grant', status: 200, extra: 'h=codex' })
}

export const revoke = async (req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> => {
  const c = ctx.codex
  if (!c) return deny(res, ctx, req, 404, 'not_enabled', 'barrito: paid Codex routing is not enabled on this router')
  if (!control(req, c)) return deny(res, ctx, req, 403, 'no_control', 'barrito: Codex grants need the local control secret')
  const parsed = parse(await body(req, ctx.maxBody))
  const g = typeof parsed.token === 'string' ? c.grants.get(parsed.token) : undefined
  if (g) c.grants.delete(String(parsed.token))
  json(res, 200, { ok: true })
  line(ctx.log, ctx.t0, { id: g?.id ?? '-', method: req.method, path: '/codex/revoke', to: 'local', reason: 'revoke', status: 200, extra: 'h=codex' })
}

// /v1/responses* for Codex: grant-checked, budget-reserved, forwarded byte for byte (no transforms)
export const responses = async (req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> => {
  const c = ctx.codex
  const path = (req.url ?? '').split('?')[0] ?? ''
  if (!c) return deny(res, ctx, req, 404, 'not_enabled', 'barrito: paid Codex routing is not enabled on this router')
  const token = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]?.trim()
  const g = token ? c.grants.get(token) : undefined
  if (!g || g.exp <= c.now()) return deny(res, ctx, req, 403, 'not_authorized', 'barrito: paid Codex request not authorized; launch with: barrito exec codex --gateway')
  if (req.headers.upgrade) return deny(res, ctx, req, 426, 'websocket', 'barrito: WebSocket transport is not supported; Codex must use HTTP/SSE (supports_websockets=false)', g.id)
  if (req.method !== 'POST' || path !== '/v1/responses') return deny(res, ctx, req, 404, 'unsupported', 'barrito: only POST /v1/responses is routed for Codex', g.id)
  const identity = ctx.config.identities[g.id]
  const why = policy(identity)
  if (why || !identity) return deny(res, ctx, req, 403, why ?? 'unknown_identity', `barrito: paid Codex is not allowed for ${g.id} (${why})`, g.id)

  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) abort.abort()
  })
  const raw = await body(req, ctx.maxBody)
  if (abort.signal.aborted) return
  const parsed = parse(raw)
  const model = typeof parsed.model === 'string' ? parsed.model : ''
  if (model !== g.model) return deny(res, ctx, req, 403, 'model_not_authorized', `barrito: model ${model || '-'} is not the authorized ${g.model}`, g.id, model || '-')
  const price = c.prices(model)
  if (!priced(price)) return deny(res, ctx, req, 402, 'price_unknown', `barrito: no valid Gateway price for ${model}; paid requests stay blocked until barrito models sync finds one`, g.id, model)

  // worst case: every body byte is an uncached input token, plus the output cap
  const out = typeof parsed.max_output_tokens === 'number' && parsed.max_output_tokens > 0 ? parsed.max_output_tokens : OUT_CAP
  const micros = Math.ceil((raw.length * price.input + out * price.output) * 1e6)
  const limit = identity.codex?.daily_gateway_usd ?? 0
  const ticket = c.budget.reserve(g.id, micros, Math.round(limit * 1e6))
  if (ticket === 'budget_exhausted') return deny(res, ctx, req, 402, ticket, `barrito: ${g.id}'s paid Codex budget ($${limit.toFixed(2)}/day, $${remaining(c, g.id, limit).toFixed(2)} left) cannot cover this request's $${usd(micros).toFixed(2)} reservation; resets ${reset(c.now())}; no upstream request was sent`, g.id, model)
  if (ticket === 'budget_unavailable') return deny(res, ctx, req, 402, ticket, 'barrito: Codex budget state is unreadable or could not be saved (codex-spend.json in the barrito state dir); paid requests are blocked until it is fixed and the router restarted', g.id, model)

  const settle = (micro: number | null): void => c.budget.settle(ticket, micro)
  const end = (status: number | string, extra: string): void =>
    line(ctx.log, ctx.t0, { id: g.id, method: req.method, path, model, to: 'gateway', reason: 'explicit', status, extra: `h=codex ${extra}` })
  const key = ctx.keys.get(identity)
  if (key == null) {
    settle(0)
    noKey(res, g.id, identity)
    return end(500, 'outcome=no_key cost_usd=0.000000')
  }
  const headers = forward(req.headers, { proxy: true })
  headers.authorization = `Bearer ${key}`
  const release = await ctx.gate.acquire(g.id, abort.signal)
  if (!release || abort.signal.aborted) {
    settle(0)
    if (abort.signal.aborted) return
    fail(res, 503, 'api_error', 'barrito: upstream busy, retry shortly')
    return end(503, 'outcome=busy cost_usd=0.000000')
  }
  let up: UpstreamResponse
  try {
    // one hop, never retried: a resent request could be billed twice
    up = await hop(ctx.upstreams.gateway + path, req, headers, raw.length ? raw : undefined, abort.signal)
  } catch (error) {
    settle(null)
    if (abort.signal.aborted) return end(499, 'outcome=aborted cost_usd=unknown')
    fail(res, 502, 'api_error', `barrito: gateway unreachable: ${error instanceof Error ? error.message : String(error)}`)
    return end(502, 'outcome=connect_error cost_usd=unknown')
  } finally {
    release()
  }

  const sse = (up.headers.get('content-type') || '').includes('text/event-stream')
  const m = meter()
  reply(up, res, {
    tap: (chunk: Buffer) => m.push(chunk, sse),
    done: () => {
      const usage = m.done(sse)
      // a plain non-2xx error reply (401/429/5xx JSON) generated nothing billable; a 2xx or stream without usage stays unknown
      const failed = !sse && (up.status < 200 || up.status >= 300)
      const spent = usage ? cost(price, usage) : failed ? 0 : null
      settle(spent === null ? null : spent * 1e6)
      if (usage) ctx.spend.record(g.id, model, usage)
      const tokens = usage
        ? `in=${(usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)} cached=${usage.cache_read_input_tokens ?? 0} out=${usage.output_tokens ?? 0}`
        : ''
      end(up.status, [sse && 'stream=sse', tokens, abort.signal.aborted && 'outcome=aborted', `cost_usd=${spent === null ? 'unknown' : spent.toFixed(6)}`].filter(Boolean).join(' '))
    },
  })
}

// additive /status block; null quota: subscription quota lives inside Codex, never guessed here
export const status = (config: RouterConfig, c: CodexRouter | undefined): Record<string, unknown> | undefined => {
  if (!c) return undefined
  const today = c.budget.today()
  return Object.fromEntries(Object.entries(config.identities).map(([id, i]) => [id, {
    mode: i.codex?.mode ?? 'subscription',
    gatewayAllowed: policy(i) === null,
    gatewayToday: usd(today[id]?.spentMicros ?? 0),
    dailyLimit: i.codex?.daily_gateway_usd ?? 0,
    reserved: usd(today[id]?.reservedMicros ?? 0),
    unknownRequests: today[id]?.unknownRequests ?? 0,
    quota: null,
    resetAt: null,
  }]))
}
