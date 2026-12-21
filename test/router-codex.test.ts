import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { start } from '../src/router/server.ts'
import { create as createBudget } from '../src/router/budget.ts'
import { create as createCodex } from '../src/router/codex.ts'
import type { Budget, CodexConfig, Identity, Price, RouterConfig, Spend, Transforms, Usage } from '../src/types.ts'

const PRICE: Price = { input: 1e-6, output: 2e-6, input_cache_read: 1e-7 }
const MODEL = 'openai/gpt-x'

const identity = (id: string, codex?: Partial<CodexConfig>): Identity => ({
  id,
  claude_config_dir: `/tmp/${id}`,
  share_from: null,
  fallback: ['zai/glm-5.3'],
  match: { remotes: [], paths: [] },
  keychain: { gateway: `gw ${id}` },
  ...(codex && { codex }),
})

const paid = { allow_gateway: true, daily_gateway_usd: 2, gateway_model: MODEL }

type Seen = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string; req: IncomingMessage; res: ServerResponse }

const boot = async ({ handler, budget, limit, transforms }: {
  handler: (s: Seen) => void
  budget?: Budget
  limit?: number
  transforms?: Transforms
}) => {
  const seen: Seen[] = []
  const upstream = http.createServer((req, res) => {
    res.on('error', () => {})
    let body = ''
    req.on('data', (c: Buffer) => { body += c })
    req.on('end', () => {
      const s = { method: req.method, url: req.url, headers: req.headers, body, req, res }
      seen.push(s)
      handler(s)
    })
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const up = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const logs: string[] = []
  const spent: { id: string; model: string; usage: Usage }[] = []
  const spend: Spend = { record: (id, model, usage) => { spent.push({ id, model, usage }); return 0 }, today: () => ({}) }
  const config: RouterConfig = {
    identities: {
      personal: identity('personal', { ...paid, daily_gateway_usd: limit ?? 2 }),
      work: identity('work'),
    },
  }
  const cx = createCodex({ secret: 'ctl', budget: budget ?? createBudget({ statePath: mkdtempSync(path.join(os.tmpdir(), 'barrito-rc-')) }), prices: (m) => (m === MODEL ? PRICE : null) })
  const server = start({
    config,
    port: 0,
    tiers: { route: () => ({ to: 'direct' }), observe: () => ({ retry: null }), pin: () => {}, snapshot: () => ({}) },
    spend,
    keychain: { get: (s) => (s === 'gw personal' ? 'real-gw-key' : null) },
    log: (l) => logs.push(l),
    upstreams: { direct: up, gateway: up },
    transforms,
    codex: cx,
  })
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  const call = (p: string, { body, headers = {}, method = 'POST' }: { body?: string; headers?: Record<string, string>; method?: string } = {}) =>
    fetch(`http://127.0.0.1:${port}${p}`, { method, body, headers: { 'content-type': 'application/json', ...headers } })
  const grant = async (id = 'personal'): Promise<string> => {
    const r = await call('/codex/grant', { body: JSON.stringify({ identity: id }), headers: { 'x-barrito-control': 'ctl' } })
    return ((await r.json()) as { token: string }).token
  }
  const stop = async () => {
    server.closeAllConnections()
    upstream.closeAllConnections()
    server.close()
    upstream.close()
  }
  return { seen, logs, spent, cx, call, grant, stop, port }
}

const until = async (fn: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!fn() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10))
  return fn()
}

const completed = { type: 'response.completed', response: { id: 'r1', usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 400 }, output_tokens: 180 } } }
const events = [
  'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n',
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"O"}\n\n',
  'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","delta":"{\\"a\\":1}"}\n\n',
  `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
]

const sse = (res: ServerResponse, chunks: string[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  chunks.forEach((c) => res.write(c))
  res.end()
}

const req = (extra: Record<string, unknown> = {}) => JSON.stringify({ model: MODEL, stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], ...extra })

test('grant: needs the control secret and an identity whose config allows paid Codex', async () => {
  const r = await boot({ handler: () => {} })
  try {
    assert.equal((await r.call('/codex/grant', { body: '{"identity":"personal"}' })).status, 403)
    assert.equal((await r.call('/codex/grant', { body: '{"identity":"personal"}', headers: { 'x-barrito-control': 'nope' } })).status, 403)
    const work = await r.call('/codex/grant', { body: '{"identity":"work"}', headers: { 'x-barrito-control': 'ctl' } })
    assert.equal(work.status, 403) // Claude fallback chain configured, no codex table → still no paid Codex
    assert.match(((await work.json()) as { error: { message: string } }).error.message, /gateway_disabled/)
    const ok = await r.call('/codex/grant', { body: '{"identity":"personal"}', headers: { 'x-barrito-control': 'ctl' } })
    assert.equal(ok.status, 200)
    const g = (await ok.json()) as { token: string; model: string; limit: number; remaining: number }
    assert.equal(g.model, MODEL)
    assert.deepEqual([g.limit, g.remaining], [2, 2])
    assert.match(g.token, /^[0-9a-f]{48}$/)
    assert.deepEqual((g as unknown as { codex: unknown }).codex, { allow_gateway: true, daily_gateway_usd: 2, gateway_model: MODEL })
    assert.equal(r.seen.length, 0)
  } finally {
    await r.stop()
  }
})

test('grant: a budget below one request\'s minimum reservation is refused with the amount and reset time', async () => {
  // 32k output tokens × $2/M = $0.064 minimum
  const r = await boot({ handler: () => {}, limit: 0.05 })
  try {
    const res = await r.call('/codex/grant', { body: '{"identity":"personal"}', headers: { 'x-barrito-control': 'ctl' } })
    assert.equal(res.status, 402)
    const b = (await res.json()) as { error: { message: string }; codex: unknown }
    assert.match(b.error.message, /\$0\.05 of its \$0\.05\/day .* minimum reservation of \$0\.06; resets \d{4}-/)
    assert.deepEqual(b.codex, { allow_gateway: true, daily_gateway_usd: 0.05, gateway_model: MODEL })
  } finally {
    await r.stop()
  }
})

test('unauthorized Responses requests are refused locally with zero upstream calls', async () => {
  const r = await boot({ handler: (s) => sse(s.res, events) })
  try {
    const cases: [string, Record<string, string>][] = [
      ['/v1/responses', {}],
      ['/v1/responses', { authorization: 'Bearer barrito:personal' }], // a bare handle is not consent
      ['/v1/responses', { 'x-barrito-identity': 'personal', authorization: 'Bearer max-oauth' }], // never the Claude path
      ['/gateway/v1/responses', { authorization: 'Bearer barrito:personal' }], // legacy Codex Gateway env
    ]
    for (const [p, headers] of cases) {
      const res = await r.call(p, { body: req(), headers })
      assert.equal(res.status, 403, `${p} ${JSON.stringify(headers)}`)
      await res.text()
    }
    assert.equal(r.seen.length, 0)
    assert.ok(r.logs.every((l) => l.includes('h=codex cost_usd=0.000000')))
  } finally {
    await r.stop()
  }
})

test('authorized SSE: bytes forwarded in order and untransformed, real key swapped in, cached tokens priced once', async () => {
  const calls: string[] = []
  const tx = { anthropic: () => { calls.push('anthropic'); throw new Error('no') }, openai: () => { calls.push('openai'); throw new Error('no') } } as unknown as Transforms
  // the last event is split mid-line to prove fragmented SSE still meters
  const last = events[3]!
  const r = await boot({ handler: (s) => sse(s.res, [...events.slice(0, 3), last.slice(0, 40), last.slice(40)]), transforms: tx })
  try {
    const token = await r.grant()
    const body = req()
    const res = await r.call('/v1/responses', { body, headers: { authorization: `Bearer ${token}`, 'x-barrito-identity': 'work' } })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), events.join(''))
    const up = r.seen[0]!
    assert.equal(up.url, '/v1/responses')
    assert.equal(up.body, body)
    assert.equal(up.headers.authorization, 'Bearer real-gw-key')
    assert.equal(up.headers['x-barrito-identity'], undefined)
    assert.deepEqual(calls, [])
    await until(() => r.logs.some((l) => l.includes('/v1/responses')))
    assert.deepEqual(r.spent, [{ id: 'personal', model: MODEL, usage: { input_tokens: 800, output_tokens: 180, cache_read_input_tokens: 400 } }])
    const usd = 800 * 1e-6 + 400 * 1e-7 + 180 * 2e-6
    assert.match(r.logs.at(-1)!, new RegExp(` personal POST /v1/responses ${MODEL} → gateway \\(explicit\\) 200 \\d+ms h=codex stream=sse in=1200 cached=400 out=180 cost_usd=${usd.toFixed(6)}$`))
    assert.deepEqual(r.cx.budget.today().personal, { spentMicros: Math.ceil(usd * 1e6), reservedMicros: 0, unknownRequests: 0 })
  } finally {
    await r.stop()
  }
})

test('authorized JSON response: usage extracted from the structured body', async () => {
  const r = await boot({ handler: (s) => { s.res.writeHead(200, { 'content-type': 'application/json' }); s.res.end(JSON.stringify({ id: 'r', usage: { input_tokens: 10, output_tokens: 5 } })) } })
  try {
    const token = await r.grant()
    const res = await r.call('/v1/responses', { body: req({ stream: false }), headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.status, 200)
    await res.json()
    await until(() => r.spent.length > 0)
    assert.deepEqual(r.spent[0]?.usage, { input_tokens: 10, output_tokens: 5 })
  } finally {
    await r.stop()
  }
})

test('wrong model, unknown price, WebSocket upgrade and other paths are refused before upstream', async () => {
  const r = await boot({ handler: (s) => sse(s.res, events) })
  try {
    const token = await r.grant()
    const auth = { authorization: `Bearer ${token}` }
    assert.equal((await r.call('/v1/responses', { body: req({ model: 'openai/other' }), headers: auth })).status, 403)
    const ws = await new Promise<number>((done) => {
      const q = http.request({ host: '127.0.0.1', port: r.port, path: '/v1/responses', method: 'GET', headers: { ...auth, upgrade: 'websocket', connection: 'Upgrade' } })
      q.on('response', (res) => { res.resume(); done(res.statusCode ?? 0) })
      q.on('upgrade', () => done(101))
      q.on('error', () => done(-1))
      q.end()
    })
    assert.equal(ws, 426)
    assert.equal((await r.call('/v1/responses/r1', { method: 'GET', headers: auth })).status, 404)
    assert.equal(r.seen.length, 0)
  } finally {
    await r.stop()
  }
})

test('budget: concurrent requests that would exceed the daily limit get 402 and never reach upstream', async () => {
  const held: ServerResponse[] = []
  // $0.10/day; each reservation is ≥ 32k output tokens × $2/M = $0.064
  const r = await boot({ handler: (s) => { held.push(s.res); s.res.writeHead(200, { 'content-type': 'text/event-stream' }) }, limit: 0.1 })
  try {
    const token = await r.grant()
    const first = r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${token}` } })
    await until(() => r.seen.length === 1)
    const second = await r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${token}` } })
    assert.equal(second.status, 402)
    assert.match(((await second.json()) as { error: { message: string } }).error.message, /\$0\.10\/day, \$0\.04 left\) cannot cover this request's \$0\.06 reservation; resets \d{4}-\d\d-\d\dT[\d:.]+Z; no upstream request was sent/)
    assert.equal(r.seen.length, 1)
    assert.match(r.logs.at(-1)!, /→ local \(budget_exhausted\) 402 \d+ms h=codex cost_usd=0\.000000$/)
    held[0]!.end(events.join(''))
    await (await first).text()
  } finally {
    await r.stop()
  }
})

test('client abort cancels the upstream stream; unknown cost keeps the reservation', async () => {
  let upstreamClosed = false
  const r = await boot({
    handler: (s) => {
      s.res.on('close', () => { upstreamClosed = true })
      s.res.writeHead(200, { 'content-type': 'text/event-stream' })
      s.res.write(events[0]!)
    },
  })
  try {
    const token = await r.grant()
    const ac = new AbortController()
    const res = await fetch(`http://127.0.0.1:${r.port}/v1/responses`, { method: 'POST', body: req(), headers: { authorization: `Bearer ${token}` }, signal: ac.signal })
    const reader = res.body!.getReader()
    await reader.read()
    ac.abort()
    assert.ok(await until(() => upstreamClosed), 'upstream request cancelled')
    assert.ok(await until(() => r.logs.some((l) => l.includes('outcome=aborted'))))
    assert.match(r.logs.at(-1)!, /h=codex stream=sse outcome=aborted cost_usd=unknown$/)
    const t = r.cx.budget.today().personal!
    assert.equal(t.unknownRequests, 1)
    assert.ok(t.spentMicros > 0 && t.reservedMicros === 0)
    assert.equal(r.spent.length, 0)
  } finally {
    await r.stop()
  }
})

test('missing terminal usage is cost unknown; upstream JSON errors pass through once, never retried, and cost nothing', async () => {
  let n = 0
  const r = await boot({
    handler: (s) => {
      n++
      if (n === 1) return sse(s.res, events.slice(0, 2)) // stream ends without response.completed
      if (n === 3) {
        s.res.writeHead(500, { 'content-type': 'application/json' })
        return s.res.end('{"error":{"type":"server_error","message":"boom"}}')
      }
      s.res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' })
      s.res.end('{"error":{"type":"rate_limit","message":"slow down"}}')
    },
  })
  try {
    const token = await r.grant()
    const a = await r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${token}` } })
    await a.text()
    const b = await r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${token}` } })
    assert.equal(b.status, 429)
    assert.equal(b.headers.get('retry-after'), '7')
    assert.match(await b.text(), /slow down/)
    const c = await r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${token}` } })
    assert.equal(c.status, 500)
    await c.text()
    await until(() => r.logs.filter((l) => l.includes('/v1/responses')).length === 3)
    assert.equal(n, 3)
    assert.deepEqual(r.logs.filter((l) => l.includes('/v1/responses')).map((l) => l.split(' ').at(-1)), ['cost_usd=unknown', 'cost_usd=0.000000', 'cost_usd=0.000000'])
    const t = r.cx.budget.today().personal!
    assert.equal(t.unknownRequests, 1)
    assert.equal(t.reservedMicros, 0)
  } finally {
    await r.stop()
  }
})

test('revoked and expired grants stop working; /status adds a codex block without touching spend', async () => {
  const r = await boot({ handler: (s) => sse(s.res, events) })
  try {
    const token = await r.grant()
    assert.equal((await r.call('/codex/revoke', { body: JSON.stringify({ token }), headers: { 'x-barrito-control': 'ctl' } })).status, 200)
    assert.equal((await r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${token}` } })).status, 403)
    const old = await r.grant()
    r.cx.grants.get(old)!.exp = 0
    assert.equal((await r.call('/v1/responses', { body: req(), headers: { authorization: `Bearer ${old}` } })).status, 403)
    assert.equal(r.seen.length, 0)
    const s = (await (await r.call('/status', { method: 'GET' })).json()) as { spend: unknown; codex: Record<string, unknown> }
    assert.deepEqual(s.spend, {})
    assert.deepEqual(s.codex.personal, { mode: 'subscription', gatewayAllowed: true, gatewayToday: 0, dailyLimit: 2, reserved: 0, unknownRequests: 0, quota: null, resetAt: null })
    assert.equal((s.codex.work as { gatewayAllowed: boolean }).gatewayAllowed, false)
  } finally {
    await r.stop()
  }
})
