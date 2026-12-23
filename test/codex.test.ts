import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, chmodSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { load, save } from '../src/config.ts'
import { EventEmitter } from 'node:events'
import { auth, canonical, codexOf, inspect, plan, readQuota, subcommand, twin, UNSET } from '../src/codex.ts'
import type { QuotaChild } from '../src/codex.ts'
import { codex as execCodex } from '../src/cli/exec.ts'
import which from '../src/cli/which.ts'
import logs from '../src/cli/logs.ts'
import { cellQuota, codexQuotas, codexTable } from '../src/cli/status.ts'
import { codexBits } from '../src/cli/doctor.ts'
import { root } from '../src/paths.ts'
import type { CommandCtx, Config, Identity, Resolution } from '../src/types.ts'

const keys = ['BARRITO_HOME', 'BARRITO_LOG', 'BARRITO_STATE']
let prev: Record<string, string | undefined>
let tmp: string

beforeEach(() => {
  prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  tmp = mkdtempSync(path.join(os.tmpdir(), 'barrito-codex-'))
  process.env.BARRITO_HOME = tmp
  process.env.BARRITO_LOG = path.join(tmp, 'barrito.log')
  process.env.BARRITO_STATE = path.join(tmp, 'state')
})

afterEach(() => {
  keys.forEach((k) => {
    if (prev[k] === undefined) delete process.env[k]
    else process.env[k] = prev[k]
  })
})

const idn = (id: string, over: Partial<Identity> = {}): Identity => ({
  id,
  claude_config_dir: path.join(tmp, `.claude-${id}`),
  share_from: null,
  fallback: ['zai/glm-5.3'], // a Claude paid chain must never authorize Codex spend
  match: { remotes: [], paths: [] },
  keychain: { gateway: `Gateway ${id}` },
  ...over,
})

const config = (over: Partial<Record<'personal' | 'work', Partial<Identity>>> = {}, harness: Config['harness'] = {}): Config => ({
  port: 4141,
  default: 'personal',
  identities: { personal: idn('personal', over.personal), work: idn('work', over.work) },
  models: { include: [], exclude: [], require: [], max_input_price: null, pin: [], labels: {}, agents: {} },
  graft: { roots: [], repos: [] },
  harness,
})

const login = (id: string, body: unknown = { auth_mode: 'chatgpt', tokens: { account_id: `acct-${id}`, access_token: 'secret-at' } }): string => {
  const home = path.join(tmp, `.codex-${id}`)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(home, 'auth.json'), typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 })
  return home
}

const by = (r: Partial<Resolution> & { id: string }) => (): Resolution => ({ rule: 'path', detail: '/repo/**', ...r })

// ── config ────────────────────────────────────────────────────────────────────

test('config: [identities.<id>.codex] loads, expands home and round-trips through save', () => {
  const file = path.join(tmp, 'config.toml')
  writeFileSync(file, '[identities.personal]\nclaude_config_dir = "~/.claude"\n[identities.personal.codex]\nhome = "~/.codex-personal"\nmode = "subscription"\nallow_gateway = false\ndaily_gateway_usd = 0\n')
  const c = load(file)
  assert.deepEqual(c.identities.personal?.codex, { home: path.join(tmp, '.codex-personal'), mode: 'subscription', allow_gateway: false, daily_gateway_usd: 0 })
  assert.deepEqual(c.warnings, [])
  save(c, file)
  assert.match(readFileSync(file, 'utf8'), /home = "~\/\.codex-personal"/)
  assert.deepEqual(load(file).identities.personal?.codex, c.identities.personal?.codex)
})

test('config: a missing codex table means subscription, no paid Gateway, ~/.codex-<id> (never ~/.codex)', () => {
  assert.deepEqual(codexOf({ id: 'work' }), { home: path.join(tmp, '.codex-work'), mode: 'subscription', allow_gateway: false, daily_gateway_usd: 0 })
})

test('config: invalid codex values are rejected, even on identities without match', () => {
  const file = path.join(tmp, 'config.toml')
  const bad = ['daily_gateway_usd = -1', 'daily_gateway_usd = inf', 'daily_gateway_usd = nan', 'daily_gateway_usd = "2"', 'allow_gateway = "yes"', 'mode = "gateway"', 'home = 3', 'gateway_model = ""']
  for (const line of bad) {
    writeFileSync(file, `[identities.personal.codex]\n${line}\n`)
    assert.throws(() => load(file), /identities\.personal\.codex\./, line)
  }
})

// ── homes ─────────────────────────────────────────────────────────────────────

test('homes: distinct per identity; a shared or symlinked home is a conflict', () => {
  assert.equal(twin(config(), 'personal'), null)
  const shared = config({ work: { codex: { home: path.join(tmp, '.codex-personal') } } })
  assert.equal(twin(shared, 'work'), 'personal')
  assert.equal(twin(shared, 'personal'), 'work')
  mkdirSync(path.join(tmp, '.codex-personal'))
  symlinkSync(path.join(tmp, '.codex-personal'), path.join(tmp, 'alias'))
  assert.equal(twin(config({ work: { codex: { home: path.join(tmp, 'alias') } } }), 'work'), 'personal')
  assert.equal(canonical(path.join(tmp, 'alias', 'not-yet')), path.join(canonical(path.join(tmp, '.codex-personal')), 'not-yet'))
})

// ── auth ──────────────────────────────────────────────────────────────────────

test('auth: login modes from auth.json fixtures, never a secret value', () => {
  assert.deepEqual(auth(path.join(tmp, 'nope')), { mode: 'none', account: null })
  assert.deepEqual(auth(login('a')), { mode: 'chatgpt', account: 'acct-a' })
  assert.deepEqual(auth(login('b', { tokens: { id_token: 'x' }, OPENAI_API_KEY: null })), { mode: 'chatgpt', account: null })
  assert.deepEqual(auth(login('c', { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x' })), { mode: 'apikey', account: null })
  assert.deepEqual(auth(login('d', { OPENAI_API_KEY: 'sk-x' })), { mode: 'apikey', account: null })
  assert.deepEqual(auth(login('e', { auth_mode: 'agentIdentity' })), { mode: 'unknown', account: null })
  assert.deepEqual(auth(login('f', '{not json')), { mode: 'unknown', account: null })
  assert.deepEqual(auth(login('g', {})), { mode: 'unknown', account: null })
})

// ── args ──────────────────────────────────────────────────────────────────────

test('inspect: provider-affecting args are refused; -C/--cd names the target repo', () => {
  assert.match(inspect(['-c', 'model_provider="x"']).error ?? '', /model_provider/)
  assert.match(inspect(['--config=model_providers.x.base_url="y"']).error ?? '', /model_providers/)
  assert.match(inspect(['-ccli_auth_credentials_store="keyring"']).error ?? '', /cli_auth_credentials_store/)
  assert.match(inspect(['-c', 'openai_base_url="http://evil"']).error ?? '', /openai_base_url/)
  assert.match(inspect(['--oss']).error ?? '', /--oss/)
  assert.deepEqual(inspect(['-c', 'model="o3"', 'exec', 'hi']), { error: null, cd: null })
  assert.equal(inspect(['-C', '/w/asf/x']).cd, '/w/asf/x')
  assert.equal(inspect(['--cd=/w/asf/y']).cd, '/w/asf/y')
  // profiles can carry their own model_provider, so they cannot override the pinned one
  for (const args of [['-p', 'work'], ['--profile', 'work'], ['--profile=work'], ['-c', 'profile="work"'], ['-c', 'profiles.work.model_provider="x"']]) {
    assert.match(inspect(args).error ?? '', /profile/, args.join(' '))
  }
})

test('subcommand: option values are skipped, so -m doctor is not the doctor subcommand', () => {
  assert.equal(subcommand(['-m', 'doctor', 'exec', 'hi']), 'exec')
  assert.equal(subcommand(['-m', 'doctor']), '')
  assert.equal(subcommand(['-C', '/repo', 'login']), 'login')
  assert.equal(subcommand(['--full-auto', 'resume']), 'resume')
})

// ── plan ──────────────────────────────────────────────────────────────────────

test('plan: subscription launch selects the home, pins the native provider and file login store', () => {
  const home = login('personal')
  const p = plan({ config: config(), cwd: '/repo', args: ['exec', 'hi'], who: by({ id: 'personal' }), env: {} })
  assert.ok(p.ok)
  assert.deepEqual(p.launch, {
    identity: 'personal', mode: 'subscription', home,
    env: { BARRITO_IDENTITY: 'personal', CODEX_HOME: home },
    unset: UNSET,
    args: ['-c', 'model_provider="openai"', '-c', 'cli_auth_credentials_store="file"', 'exec', 'hi'],
  })
  for (const k of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'AI_GATEWAY_API_KEY', 'BARRITO_CODEX_TOKEN']) assert.ok(UNSET.includes(k), k)
})

test('plan: personal and work resolve to distinct homes', () => {
  login('personal')
  login('work')
  const a = plan({ config: config(), cwd: '/w/tbarho/x', args: [], who: by({ id: 'personal' }), env: {} })
  const b = plan({ config: config(), cwd: '/w/asf/x', args: [], who: by({ id: 'work' }), env: {} })
  assert.ok(a.ok && b.ok)
  assert.notEqual(a.launch.home, b.launch.home)
  assert.equal(b.launch.env.CODEX_HOME, path.join(tmp, '.codex-work'))
})

test('plan: no login, an API key login or an unknown mode stops with a fix, never a paid route', () => {
  const none = plan({ config: config(), cwd: '/r', args: ['exec', 'hi'], who: by({ id: 'personal' }), env: {} })
  assert.ok(!none.ok)
  assert.equal(none.reason, 'login_required')
  assert.match(none.error, /no ChatGPT login in ~\/\.codex-personal\nRun: BARRITO_IDENTITY=personal barrito exec codex -- login/)
  assert.match(none.error, /Paid Gateway was not used/)
  login('personal', { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x' })
  const key = plan({ config: config(), cwd: '/r', args: [], who: by({ id: 'personal' }), env: {} })
  assert.ok(!key.ok && key.reason === 'apikey_login')
  assert.ok(!key.error.includes('sk-x'))
  login('personal', { auth_mode: 'mystery' })
  const odd = plan({ config: config(), cwd: '/r', args: [], who: by({ id: 'personal' }), env: {} })
  assert.ok(!odd.ok && odd.reason === 'unknown_auth')
  assert.match(odd.error, /Run: BARRITO_IDENTITY=personal barrito exec codex -- logout, then BARRITO_IDENTITY=personal barrito exec codex -- login \(or inspect ~\/\.codex-personal\/auth\.json\)/)
  // an option value is not a subcommand: -m doctor still needs a login
  const model = plan({ config: config(), cwd: '/r', args: ['-m', 'doctor'], who: by({ id: 'personal' }), env: {} })
  assert.ok(!model.ok && model.reason === 'unknown_auth')
})

test('plan: an unknown BARRITO_IDENTITY or a missing config says which, not just "unknown identity"', () => {
  const env = plan({ config: config(), cwd: '/r', args: [], env: { BARRITO_IDENTITY: 'nope' } })
  assert.ok(!env.ok && env.reason === 'unknown_identity')
  assert.equal(env.error, 'barrito: BARRITO_IDENTITY=nope is not configured (known: personal, work); unset it')
  const none = plan({ config: { ...config(), identities: {} }, cwd: '/r', args: [], who: by({ id: 'personal' }), env: {} })
  assert.ok(!none.ok)
  assert.match(none.error, /^barrito: no config at .*config\.toml; run barrito init$/)
})

test('plan: login, logout, --help and --version run without a stored login', () => {
  for (const args of [['login'], ['login', '--device-auth'], ['logout'], ['--help'], ['exec', '--help'], ['--version']]) {
    const p = plan({ config: config(), cwd: '/r', args, who: by({ id: 'personal' }), env: {} })
    assert.ok(p.ok, args.join(' '))
    assert.equal(p.auth, 'none')
  }
  // -C takes a value; login after it is still the login subcommand, from any repo when BARRITO_IDENTITY names the identity
  const who = (_: string, env: NodeJS.ProcessEnv): Resolution => env.BARRITO_IDENTITY
    ? { id: env.BARRITO_IDENTITY, rule: 'env', detail: 'BARRITO_IDENTITY' }
    : { id: 'work', rule: 'path', detail: '/w/asf/**' }
  const p = plan({ config: config(), cwd: '/r', args: ['-C', '/w/asf/x', 'login'], who, env: { BARRITO_IDENTITY: 'personal' } })
  assert.ok(p.ok && p.launch.identity === 'personal')
})

test('plan: an inherited BARRITO_IDENTITY that contradicts the repo rules stops', () => {
  login('personal')
  const who = (_: string, env: NodeJS.ProcessEnv): Resolution => env.BARRITO_IDENTITY
    ? { id: env.BARRITO_IDENTITY, rule: 'env', detail: 'BARRITO_IDENTITY' }
    : { id: 'work', rule: 'path', detail: '/w/asf/**' }
  const p = plan({ config: config(), cwd: '/w/asf/x', args: [], who, env: { BARRITO_IDENTITY: 'personal' } })
  assert.ok(!p.ok)
  assert.equal(p.reason, 'identity_conflict')
  assert.match(p.error, /BARRITO_IDENTITY=personal but \/w\/asf\/x belongs to work/)
})

test('plan: -C resolves the identity of the target repo, not the cwd', () => {
  login('work')
  const seen: string[] = []
  const who = (dir: string): Resolution => {
    seen.push(dir)
    return dir.startsWith('/w/asf') ? { id: 'work', rule: 'path', detail: '/w/asf/**' } : { id: 'personal', rule: 'path', detail: '/w/tbarho/**' }
  }
  const p = plan({ config: config(), cwd: '/w/tbarho/x', args: ['-C', '../../asf/y', 'exec', 'hi'], who, env: {} })
  assert.deepEqual(seen, ['/w/asf/y'])
  assert.ok(p.ok && p.launch.identity === 'work')
})

test('plan: disabled mode, shared homes, provider overrides and legacy [harness.codex] env stop the launch', () => {
  login('personal')
  const off = plan({ config: config({ personal: { codex: { mode: 'disabled' } } }), cwd: '/r', args: [], who: by({ id: 'personal' }), env: {} })
  assert.ok(!off.ok && off.reason === 'disabled')
  const shared = plan({ config: config({ work: { codex: { home: path.join(tmp, '.codex-personal') } } }), cwd: '/r', args: [], who: by({ id: 'work' }), env: {} })
  assert.ok(!shared.ok && shared.reason === 'home_conflict')
  assert.match(shared.error, /also personal's home\.\nConfigure a distinct identities\.work\.codex\.home\.\nNo Codex session was started\./)
  const override = plan({ config: config(), cwd: '/r', args: ['-c', 'model_provider="oss"'], who: by({ id: 'personal' }), env: {} })
  assert.ok(!override.ok && override.reason === 'provider_override')
  const legacy = plan({ config: config({}, { codex: { env: { OPENAI_BASE_URL: '{gateway}/v1' } } }), cwd: '/r', args: [], who: by({ id: 'personal' }), env: {} })
  assert.ok(!legacy.ok && legacy.reason === 'legacy_config')
})

test('plan --gateway: default-deny; needs allow_gateway, a budget, a model and a matched repo', () => {
  const run = (codex: Identity['codex'], rule: Resolution['rule'] = 'path') =>
    plan({ config: config({ personal: { codex } }), cwd: '/r', args: ['exec', 'hi'], gateway: true, who: by({ id: 'personal', rule }), env: {} })
  const off = run(undefined)
  assert.ok(!off.ok && off.reason === 'gateway_disabled')
  // every missing gate in one paste-ready fix
  assert.match(off.error, /^barrito: paid Gateway for personal is missing allow_gateway, daily_gateway_usd, gateway_model\. Set in .*config\.toml:\n\n\[identities\.personal\.codex\]\nallow_gateway = true\ndaily_gateway_usd = 5\ngateway_model = "openai\/gpt-5"\n\nthen restart the router\.\nNo upstream request was sent\.$/)
  assert.equal((run({ allow_gateway: true }) as { reason: string }).reason, 'no_budget')
  assert.equal((run({ allow_gateway: true, daily_gateway_usd: 2 }) as { reason: string }).reason, 'no_model')
  const ok = { allow_gateway: true, daily_gateway_usd: 2, gateway_model: 'openai/gpt-x' }
  assert.equal((run(ok, 'default') as { reason: string }).reason, 'default_identity')
  const p = run(ok)
  assert.ok(p.ok)
  assert.equal(p.launch.mode, 'gateway')
  assert.deepEqual(p.launch.args.slice(0, 8), [
    '-c', 'model_providers.barrito={name="barrito",base_url="http://127.0.0.1:4141/v1",env_key="BARRITO_CODEX_TOKEN",wire_api="responses",supports_websockets=false}',
    '-c', 'model_provider="barrito"',
    '-c', 'model="openai/gpt-x"',
    '-c', 'cli_auth_credentials_store="file"',
  ])
})

// ── barrito exec codex ────────────────────────────────────────────────────────

type Ctx = CommandCtx & { codes: number[] }
const ctx = (c: Config): Ctx => {
  const codes: number[] = []
  return { config: c, codes, print: () => {}, exit: (n: number) => { codes.push(n) } }
}

const gatewayConfig = () => config({ personal: { codex: { allow_gateway: true, daily_gateway_usd: 2, gateway_model: 'openai/gpt-x' } } })

test('exec codex: subscription launch removes inherited credentials from the child env and logs launch + exit', async (t) => {
  t.mock.method(console, 'error', () => {})
  const home = login('personal')
  const spawned: { real: string; args: string[]; env: NodeJS.ProcessEnv }[] = []
  const lines: string[] = []
  const posts: string[] = []
  const c = ctx(config())
  await execCodex('codex', ['--', 'exec', 'hi'], c, {
    real: '/opt/codex',
    env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-leak', OPENAI_BASE_URL: 'http://127.0.0.1:4141/gateway/v1', CODEX_API_KEY: 'k', BARRITO_CODEX_TOKEN: 'old' },
    spawn: async (real, args, env) => { spawned.push({ real, args, env }); return 0 },
    post: async (url) => { posts.push(url); return null },
    log: (l) => lines.push(l),
    cwd: '/r',
  })
  assert.deepEqual(c.codes, [0])
  assert.equal(posts.length, 0) // subscription never talks to the paid router
  const s = spawned[0]!
  assert.equal(s.env.CODEX_HOME, home)
  for (const k of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'BARRITO_CODEX_TOKEN']) assert.equal(k in s.env, false, k)
  assert.equal(s.env.PATH, '/usr/bin')
  assert.deepEqual(s.args.slice(-2), ['exec', 'hi'])
  assert.match(lines[0] ?? '', / personal EXEC codex - → direct \(subscription\) started \d+ms h=codex event=launch auth=chatgpt cost_usd=na$/)
  assert.match(lines[1] ?? '', / personal EXEC codex - → direct \(subscription\) exit=0 \d+ms h=codex event=exit cost_usd=na$/)
})

test('exec codex: a missing login blocks before spawn with zero paid requests, even with --gateway allowed', async (t) => {
  const err = t.mock.method(console, 'error', () => {})
  const lines: string[] = []
  let spawned = 0
  let posts = 0
  const o = { real: '/opt/codex', env: {}, cwd: '/r', spawn: async () => { spawned++; return 0 }, post: async () => { posts++; return null }, log: (l: string) => lines.push(l) }
  const c = ctx(gatewayConfig())
  await execCodex('codex', ['exec', 'hi'], c, o)
  assert.deepEqual(c.codes, [2])
  assert.equal(spawned, 0)
  assert.equal(posts, 0)
  assert.match(String(err.mock.calls[0]?.arguments[0]), /Paid Gateway was not used/)
  assert.match(lines[0] ?? '', / personal EXEC codex - → local \(login_required\) blocked \d+ms h=codex event=launch cost_usd=0\.000000$/)
})

test('exec codex --gateway: grant over the control channel, token only in the child env, revoked on exit', async (t) => {
  t.mock.method(console, 'error', () => {})
  const calls: { url: string; body: unknown; headers?: Record<string, string> }[] = []
  let env: NodeJS.ProcessEnv = {}
  let args: string[] = []
  const c = ctx(gatewayConfig())
  await execCodex('codex', ['--gateway', '--', 'exec', 'hi'], c, {
    real: '/opt/codex', env: { OPENAI_API_KEY: 'sk-leak', BARRITO_IDENTITY: 'personal' }, cwd: '/r', log: () => {},
    secret: () => 'ctl',
    post: async (url, body, o) => {
      calls.push({ url, body, headers: o?.headers })
      return url.endsWith('/codex/grant') ? { status: 200, data: { token: 'tok', model: 'openai/gpt-x', limit: 2, remaining: 1.5 } } : { status: 200, data: {} }
    },
    spawn: async (_real, a, e) => { args = a; env = e; return 3 },
  })
  assert.deepEqual(c.codes, [3])
  assert.deepEqual(calls.map((x) => [x.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, ''), x.body, x.headers?.['x-barrito-control']]), [
    ['/codex/grant', { identity: 'personal' }, 'ctl'],
    ['/codex/revoke', { token: 'tok' }, 'ctl'],
  ])
  assert.equal(env.BARRITO_CODEX_TOKEN, 'tok')
  assert.equal('OPENAI_API_KEY' in env, false)
  assert.ok(args.includes('model_provider="barrito"'))
})

test('exec codex --gateway: a refused or missing grant never spawns Codex', async (t) => {
  const err = t.mock.method(console, 'error', () => {})
  for (const [secret, reply] of [[null, null], ['ctl', { status: 403 }], ['ctl', null]] as const) {
    let spawned = 0
    const lines: string[] = []
    const c = ctx(gatewayConfig())
    await execCodex('codex', ['--gateway', 'exec', 'hi'], c, {
      real: '/opt/codex', env: { BARRITO_IDENTITY: 'personal' }, cwd: '/r', log: (l) => lines.push(l), secret: () => secret,
      post: async () => reply, spawn: async () => { spawned++; return 0 }, probe: async () => null, restart: () => 'restart-cmd',
    })
    assert.deepEqual(c.codes, [2])
    assert.equal(spawned, 0)
    assert.match(lines[0] ?? '', /\(grant_refused\) blocked/)
  }
  assert.ok(err.mock.calls.every((call) => /not authorized[\s\S]*No upstream request was sent/.test(String(call.arguments[0]))))
  assert.match(String(err.mock.calls[0]?.arguments[0]), /the router is not running; start it: barrito serve --detach/)
})

test('exec codex --gateway: the router\'s refusal, a stale router config and an old router are each named', async (t) => {
  const err = t.mock.method(console, 'error', () => {})
  const go = (o: Parameters<typeof execCodex>[3]) => execCodex('codex', ['--gateway', 'exec', 'hi'], ctx(gatewayConfig()), {
    real: '/opt/codex', env: { BARRITO_IDENTITY: 'personal' }, cwd: '/r', log: () => {}, secret: () => 'ctl', spawn: async () => 0, restart: () => 'restart-cmd', ...o,
  })
  const codex = { allow_gateway: false, daily_gateway_usd: 0, gateway_model: null }
  await go({ post: async () => ({ status: 403, data: { error: { message: 'barrito: paid Codex is not allowed for personal (gateway_disabled)' }, codex } }) })
  const refused = String(err.mock.calls.at(-1)?.arguments[0])
  assert.match(refused, /not authorized: paid Codex is not allowed for personal \(gateway_disabled\)/)
  assert.match(refused, /the router is running an older config .*; restart it: restart-cmd/)
  await go({ secret: () => null, probe: async () => ({ ok: true }) })
  assert.match(String(err.mock.calls.at(-1)?.arguments[0]), /predates paid Codex support or lost its control secret; restart it: restart-cmd/)
})

test('exec codex: --gateway after -- is refused with the right order', async (t) => {
  const err = t.mock.method(console, 'error', () => {})
  let spawned = 0
  const c = ctx(gatewayConfig())
  await execCodex('codex', ['--', '--gateway', 'exec'], c, { real: '/opt/codex', env: {}, cwd: '/r', log: () => {}, spawn: async () => { spawned++; return 0 } })
  assert.deepEqual(c.codes, [2])
  assert.equal(spawned, 0)
  assert.equal(err.mock.calls[0]?.arguments[0], 'barrito: --gateway is a barrito flag; run: barrito exec codex --gateway -- <args>')
})

test('managed shim and barrito exec codex share one entrypoint: the shim forwards args verbatim after --', () => {
  const recorder = path.join(tmp, 'rec')
  writeFileSync(recorder, '#!/usr/bin/env bash\nfor a in "$@"; do printf "[%s]" "$a"; done\n')
  chmodSync(recorder, 0o755)
  const shim = path.join(tmp, 'codex')
  writeFileSync(shim, readFileSync(path.join(root(), 'templates', 'codex-shim.sh'), 'utf8').replaceAll('__BARRITO__', JSON.stringify(recorder)).replaceAll('__BIN__', 'codex'))
  chmodSync(shim, 0o755)
  const r = spawnSync(shim, ['--gateway', 'exec', 'a b', '--help'], { encoding: 'utf8' })
  assert.equal(r.stdout, '[exec][codex][--][--gateway][exec][a b][--help]')
})

// ── which / logs / status / doctor ────────────────────────────────────────────

const printer = (c: Config) => {
  const out: string[] = []
  return { out, ctx: { config: c, print: (s: string) => { out.push(s) }, exit: () => {} } }
}

test('which --harness codex reports home, provider and paid policy; plain which is unchanged', async (t) => {
  const prevId = process.env.BARRITO_IDENTITY
  process.env.BARRITO_IDENTITY = 'work'
  t.after(() => { if (prevId === undefined) delete process.env.BARRITO_IDENTITY; else process.env.BARRITO_IDENTITY = prevId })
  const plain = printer(config())
  await which([], plain.ctx)
  assert.deepEqual(plain.out, ['work  ← env BARRITO_IDENTITY'])
  const cx = printer(config())
  await which(['--harness', 'codex'], cx.ctx)
  assert.deepEqual(cx.out, [
    'work  ← env BARRITO_IDENTITY',
    'Harness:       codex',
    'Home:          ~/.codex-work',
    'Provider:      ChatGPT subscription',
    'Paid Gateway:  disabled',
    'Login:         none',
    'Launch:        blocked (login_required)',
  ])
})

test('logs --harness codex keeps only h=codex lines', async () => {
  writeFileSync(process.env.BARRITO_LOG!, [
    't personal POST /v1/messages claude-x → direct (-) 200 5ms',
    't personal EXEC codex - → direct (subscription) started 8ms h=codex event=launch auth=chatgpt cost_usd=na',
    't work POST /gateway/v1/chat/completions - → gateway (-) 200 9ms',
    't personal POST /v1/responses openai/x → gateway (explicit) 200 9ms h=codex stream=sse in=1 cached=0 out=1 cost_usd=0.000001',
  ].join('\n') + '\n')
  const p = printer(config())
  await logs(['--harness', 'codex'], p.ctx as CommandCtx)
  assert.equal(p.out.length, 2)
  assert.ok(p.out.every((l) => l.includes(' h=codex ')))
})

test('logs --harness rejects anything but codex', async (t) => {
  const err = t.mock.method(console, 'error', () => {})
  const codes: number[] = []
  await logs(['--harness', 'claude'], { config: config(), print: () => {}, exit: (n: number) => { codes.push(n) } } as CommandCtx)
  assert.deepEqual(codes, [2])
  assert.match(String(err.mock.calls[0]?.arguments[0]), /only --harness codex is tagged in the log/)
})

test('status CODEX section: local login state, unknown quota, gateway policy, older router shows —', () => {
  login('personal')
  const c = config({ work: { codex: { allow_gateway: true, daily_gateway_usd: 2, gateway_model: 'openai/x' } } })
  assert.deepEqual(codexTable(c, { pid: 1, uptime: 1, identities: {}, spend: {}, codex: { personal: { gatewayToday: 0 }, work: { gatewayToday: 0.1642 } } }), [
    '',
    'CODEX',
    'IDENTITY   PROVIDER   LOGIN           QUOTA     GATEWAY     API TODAY',
    'personal   ChatGPT    ready           unknown   disabled    $0.00',
    'work       ChatGPT    not logged in   unknown   $2.00/day   $0.16',
    '',
    'Native subscription quota is available inside Codex.',
  ])
  assert.match(codexTable(c, null)[3] ?? '', /disabled\s+—$/)
})

test('doctor codex checks: version, per-identity login, distinct homes, paid policy', () => {
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin)
  writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
  const exec = () => 'codex-cli 0.166.0\n'
  login('personal')
  assert.deepEqual(codexBits(config(), { pathEnv: bin, exec }).map((r) => `${r.level} ${r.text}`), [
    'ok Codex CLI 0.166.0',
    'ok personal: ~/.codex-personal, ChatGPT login',
    'warn work: no ChatGPT login in ~/.codex-work. Run: BARRITO_IDENTITY=work barrito exec codex -- login',
    'ok Codex homes are distinct',
    'ok Codex paid Gateway disabled for every identity',
  ])
  login('work', { auth_mode: 'chatgpt', tokens: { account_id: 'acct-personal' } })
  assert.ok(codexBits(config(), { pathEnv: bin, exec }).some((r) => r.level === 'warn' && /personal \+ work are logged in to the same ChatGPT account/.test(r.text)))
  const shared = codexBits(config({ work: { codex: { home: path.join(tmp, '.codex-personal') } } }), { pathEnv: bin, exec })
  assert.ok(shared.some((r) => r.level === 'fail' && r.text.startsWith("work: Codex home resolves to personal's home")))
  assert.deepEqual(codexBits(config(), { pathEnv: path.join(tmp, 'none'), exec }), []) // not installed: nothing to check
  const gated = codexBits(config({ work: { codex: { allow_gateway: true } } }), { pathEnv: bin, exec })
  assert.ok(gated.some((r) => r.level === 'fail' && r.text.startsWith('paid Gateway for work is missing daily_gateway_usd, gateway_model') && r.text.includes('[identities.work.codex]')))
  // a legacy ~/.codex login nobody points at gets a note; pointing an identity at it clears the note
  mkdirSync(path.join(tmp, '.codex'))
  writeFileSync(path.join(tmp, '.codex', 'config.toml'), 'model = "o3"\n')
  const legacy = /\.codex holds a Codex login or config that barrito does not use automatically/
  assert.ok(codexBits(config(), { pathEnv: bin, exec }).some((r) => r.level === 'warn' && legacy.test(r.text)))
  assert.ok(!codexBits(config({ work: { codex: { home: '~/.codex' } } }), { pathEnv: bin, exec }).some((r) => legacy.test(r.text)))
})

const RATE = { primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 2 } }

const fake = () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { written: '', write(s: string) { this.written += s }, destroy() {} }),
    stdout: Object.assign(new EventEmitter(), { destroy() {} }),
    signals: [] as string[],
    exitCode: null as number | null,
    kill(sig?: string) { this.signals.push(sig ?? ''); return true },
  })
  const seen: { env?: NodeJS.ProcessEnv; args?: string[] } = {}
  const spawn = (_b: string, args: string[], o: { env?: NodeJS.ProcessEnv }) => { seen.env = o.env; seen.args = args; return child as unknown as QuotaChild }
  return { child, seen, spawn }
}

test('readQuota: chunked stdout, notification before id 2, sanitized env, child terminated', async () => {
  process.env.OPENAI_API_KEY = 'sk-leak'
  const f = fake()
  const p = readQuota('/h', { bin: '/bin/codex', spawn: f.spawn })
  const out = JSON.stringify({ id: 2, result: { rateLimits: RATE } }) + '\n'
  f.child.stdout.emit('data', '{"method":"note","params":{}}\n{"id":1,"result":{}}\nnot json\n')
  f.child.stdout.emit('data', out.slice(0, 20))
  f.child.stdout.emit('data', out.slice(20))
  assert.deepEqual(await p, { primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 2 } })
  delete process.env.OPENAI_API_KEY
  assert.equal(f.seen.env?.OPENAI_API_KEY, undefined)
  assert.ok(UNSET.every((k) => f.seen.env?.[k] === undefined))
  assert.equal(f.seen.env?.CODEX_HOME, '/h')
  assert.deepEqual(f.seen.args, ['-c', 'model_provider="openai"', '-c', 'cli_auth_credentials_store="file"', 'app-server', '--stdio'])
  assert.match(f.child.stdin.written, /"method":"account\/rateLimits\/read"/)
  assert.deepEqual(f.child.signals, ['SIGTERM'])
})

test('readQuota: no bin, bad payloads, rpc error, close, spawn error, and timeout all give null', async () => {
  assert.equal(await readQuota('/h'), null)
  for (const msg of [{ id: 2, result: {} }, { id: 2, result: { rateLimits: { primary: { usedPercent: 'x' }, secondary: null } } }, { id: 2, error: { code: -1, message: 'no' } }]) {
    const f = fake()
    const p = readQuota('/h', { bin: '/b', spawn: f.spawn })
    f.child.stdout.emit('data', JSON.stringify(msg) + '\n')
    assert.equal(await p, null)
    assert.deepEqual(f.child.signals, ['SIGTERM'])
  }
  const closed = fake()
  const c = readQuota('/h', { bin: '/b', spawn: closed.spawn })
  closed.child.emit('close')
  assert.equal(await c, null)
  const boom = fake()
  const e = readQuota('/h', { bin: '/b', spawn: boom.spawn })
  boom.child.emit('error', new Error('ENOENT'))
  assert.equal(await e, null)
  assert.equal(await readQuota('/h', { bin: '/b', spawn: () => { throw new Error('x') } }), null)
  const pipe = fake()
  const s = readQuota('/h', { bin: '/b', spawn: pipe.spawn })
  pipe.child.stdin.emit('error', new Error('EPIPE'))
  assert.equal(await s, null)
  const slow = fake()
  assert.equal(await readQuota('/h', { bin: '/b', spawn: slow.spawn, timeoutMs: 5 }), null)
  assert.deepEqual(slow.child.signals, ['SIGTERM'])
})

test('codexQuotas: only logged-in ChatGPT identities spawn the real codex, never the shim', async () => {
  login('personal')
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin)
  const reply = JSON.stringify({ id: 2, result: { rateLimits: RATE } })
  writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\necho "$CODEX_HOME" >> ${tmp}/spawned\necho '${reply}'\nsleep 5\n`, { mode: 0o755 })
  const q = await codexQuotas(config(), { pathEnv: bin, timeoutMs: 3000 })
  assert.deepEqual(Object.keys(q), ['personal'])
  assert.equal(q.personal?.primary?.usedPercent, 5)
  assert.equal(readFileSync(path.join(tmp, 'spawned'), 'utf8'), `${path.join(tmp, '.codex-personal')}\n`)
  assert.deepEqual(await codexQuotas(config({ personal: { codex: { mode: 'disabled' } as never } }), { pathEnv: bin }), {})
})

test('status QUOTA cell and footer', () => {
  const w = (usedPercent: number, windowDurationMins: number | null) => ({ usedPercent, windowDurationMins, resetsAt: null })
  assert.equal(cellQuota({ primary: w(4.6, 300), secondary: w(3, 10080) }), '5h 5% · 7d 3%')
  assert.equal(cellQuota({ primary: null, secondary: w(3, 10080) }), '7d 3%')
  assert.equal(cellQuota({ primary: w(1, null), secondary: w(2, null) }), '5h 1% · 7d 2%')
  assert.equal(cellQuota({ primary: w(1, 45), secondary: w(2, 2880) }), '45m 1% · 2d 2%')
  assert.equal(cellQuota({ primary: w(1, 120), secondary: null }), '2h 1%')
  assert.equal(cellQuota(null), 'unknown')
  login('personal')
  login('work')
  const quota = { primary: w(5, 300), secondary: w(3, 10080) }
  const both = codexTable(config(), null, { quotas: { personal: quota, work: quota } })
  assert.match(both[3] ?? '', /5h 5% · 7d 3%/)
  assert.ok(!both.join('\n').includes('available inside Codex'))
  assert.ok(codexTable(config(), null, { quotas: { personal: quota, work: null } }).join('\n').includes('available inside Codex'))
  const off = codexTable(config({ work: { codex: { mode: 'disabled' } as never } }), null, { quotas: { personal: quota } })
  assert.match(off[4] ?? '', /^work\s+disabled\s+—\s+—\s+disabled/)
  assert.ok(!off.join('\n').includes('available inside Codex'))
})
