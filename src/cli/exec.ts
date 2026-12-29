import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { paths } from '../paths.ts'
import { resolve } from '../identity.ts'
import { builtins, find, envFor, realBin } from '../harnesses.ts'
import { claudeChildEnv } from '../claude.ts'
import { home } from '../paths.ts'
import { missing, plan } from '../codex.ts'
import { line } from '../router/routes.ts'
import { create as createLog } from '../log.ts'
import { base, fetchJson, postJson } from './status.ts'
import { restartCmd } from '../service/index.ts'
import type { CodexConfig, CommandFn, CommandCtx, Config, Harness, Log } from '../types.ts'

const sigCode: Partial<Record<NodeJS.Signals, number>> = { SIGINT: 2, SIGTERM: 15 }

const run = async (real: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> => {
  const child = spawn(real, args, { stdio: 'inherit', env })
  ;(['SIGINT', 'SIGTERM'] as const).forEach((sig) => process.on(sig, () => child.kill(sig as NodeJS.Signals)))
  return new Promise<number>((done) => {
    child.on('exit', (c, signal) => done(c ?? (signal ? 128 + (sigCode[signal] ?? 0) : 1)))
    child.on('error', (err) => {
      console.error(`barrito: ${err.message}`)
      done(127)
    })
  })
}

const noReal = (bin: string): string => `barrito: no real "${bin}" on PATH outside the shim dir (${paths.shims}); install it or check PATH order with: barrito doctor`

export interface CodexOpts {
  post?: typeof postJson
  log?: Log
  real?: string | null
  spawn?: typeof run
  secret?: () => string | null
  env?: NodeJS.ProcessEnv
  cwd?: string
  probe?: (url: string) => Promise<unknown>
  restart?: () => string
}

const secretFile = (): string | null => {
  try { return readFileSync(path.join(paths.state, 'codex-control'), 'utf8').trim() || null } catch { return null }
}

// the router reads config once at start; a different view of this identity means it runs an older config
const drift = (seen: unknown, c: CodexConfig, restart: () => string): string | null => {
  if (typeof seen !== 'object' || seen === null) return null
  const want = { allow_gateway: c.allow_gateway, daily_gateway_usd: c.daily_gateway_usd, gateway_model: c.gateway_model ?? null }
  if (JSON.stringify(seen) === JSON.stringify(want)) return null
  return `barrito: the router is running an older config (${JSON.stringify(seen)}); restart it: ${restart()}`
}

// `barrito exec codex [--gateway] [--] args`; all notices go to stderr so Codex stdout stays scriptable
export const codex = async (bin: string, argv: string[], ctx: CommandCtx, o: CodexOpts = {}): Promise<void> => {
  const gateway = argv[0] === '--gateway'
  const raw = gateway ? argv.slice(1) : argv
  const args = raw[0] === '--' ? raw.slice(1) : raw
  if (args[0] === '--gateway') {
    console.error('barrito: --gateway is a barrito flag; run: barrito exec codex --gateway -- <args>')
    return ctx.exit(2)
  }
  const penv = o.env ?? process.env
  // launch events share the router log; maxBytes Infinity leaves rotation to the router
  const log = o.log ?? createLog({ file: paths.logs, maxBytes: Infinity })
  const t0 = Date.now()
  const event = (id: string, to: string, reason: string, status: string, extra: string): void =>
    line(log, t0, { id, method: 'EXEC', path: 'codex', to, reason, status, extra: `h=codex ${extra}` })

  const p = plan({ config: ctx.config, cwd: o.cwd ?? process.cwd(), args, gateway, env: penv })
  if (!p.ok) {
    console.error(p.error)
    event(p.id, 'local', p.reason, 'blocked', 'event=launch cost_usd=0.000000')
    return ctx.exit(2)
  }
  const { launch } = p
  const real = o.real !== undefined ? o.real : realBin(bin)
  if (!real) {
    console.error(noReal(bin))
    return ctx.exit(127)
  }

  const env: NodeJS.ProcessEnv = { ...penv, ...launch.env }
  launch.unset.forEach((k) => { delete env[k] })
  const post = o.post ?? postJson
  const url = base(ctx.config)
  const paid = launch.mode === 'gateway'
  const secret = paid ? (o.secret ?? secretFile)() : null
  let token: string | null = null
  if (paid) {
    const grant = secret ? await post(`${url}/codex/grant`, { identity: launch.identity }, { headers: { 'x-barrito-control': secret } }) : null
    const g = (grant?.data ?? {}) as { token?: unknown; remaining?: unknown; limit?: unknown; model?: unknown; codex?: unknown; error?: { message?: unknown } }
    const restart = o.restart ?? restartCmd
    const stale = drift(g.codex, p.codex, restart)
    if (!grant || grant.status !== 200 || typeof g.token !== 'string') {
      const up = !secret || !grant ? await (o.probe ?? fetchJson)(`${url}/health`) : null
      const why = grant && secret
        ? typeof g.error?.message === 'string' ? g.error.message.replace(/^barrito: /, '') : `the router refused (HTTP ${grant.status}); see barrito logs --harness codex`
        : up
          ? `the router predates paid Codex support or lost its control secret; restart it: ${restart()}`
          : 'the router is not running; start it: barrito serve --detach (or barrito init to install the service)'
      console.error(`barrito: paid Gateway launch for ${launch.identity} not authorized: ${why}${stale ? `\n${stale}` : ''}\nNo upstream request was sent.`)
      event(launch.identity, 'local', 'grant_refused', 'blocked', 'event=launch cost_usd=0.000000')
      return ctx.exit(2)
    }
    token = g.token
    env.BARRITO_CODEX_TOKEN = token
    console.error(`barrito: PAID GATEWAY | ${launch.identity} | ${String(g.model)}`)
    console.error(`Budget: $${Number(g.limit).toFixed(2)}/day | remaining: $${Number(g.remaining).toFixed(2)}`)
    if (stale) console.error(stale)
  }
  if (!paid) console.error(`barrito: ${launch.identity} | Codex | ChatGPT subscription | paid Gateway off`)

  try { mkdirSync(launch.home, { recursive: true, mode: 0o700 }) } catch {}
  // paid cost is logged per router request; a subscription launch has none barrito can see
  const to = paid ? 'gateway' : 'direct'
  const reason = paid ? 'explicit' : 'subscription'
  const cost = paid ? '' : ' cost_usd=na'
  event(launch.identity, to, reason, 'started', `event=launch auth=${paid ? 'grant' : p.auth}${cost}`)
  const code = await (o.spawn ?? run)(real, launch.args, env)
  if (token) await post(`${url}/codex/revoke`, { token }, { headers: { 'x-barrito-control': secret ?? '' } })
  event(launch.identity, to, reason, `exit=${code}`, `event=exit${cost}`)
  ctx.exit(code)
}

export default (async (argv: string[], ctx: CommandCtx): Promise<void> => {
  // a single leading -- after the bin is a pass-through marker, not an arg (`barrito exec claude -- -p x`)
  const [bin, ...raw] = argv
  if (!bin) {
    console.error('usage: barrito exec <bin> [--gateway] [--] [args…]')
    return ctx.exit(2)
  }

  const config: Config = ctx.config
  const names = [...Object.keys(builtins), ...Object.keys(config.harness ?? {})]
  const harness: Harness = names.map((n) => find(n, config)).find((h) => h?.bin === bin) ?? { name: bin, bin, level: 'gateway', env: {} }
  if (harness.name === 'codex') return codex(bin, raw, ctx)
  const rest = raw[0] === '--' ? raw.slice(1) : raw

  const r = resolve(process.cwd(), { config })
  const identity = config.identities?.[r.id]
  if (!identity || (harness.level === 'full' && !identity.claude_config_dir)) {
    console.error(identity ? `barrito: unknown identity "${r.id}" — run barrito doctor` : missing(config, r))
    return ctx.exit(2)
  }

  const real = realBin(bin)
  if (!real) {
    console.error(noReal(bin))
    return ctx.exit(127)
  }

  const vars = envFor(harness, identity, { config })
  let env: NodeJS.ProcessEnv = { ...process.env, ...vars }
  if (harness.level === 'full' && identity.claude_config_dir) env = claudeChildEnv(identity.claude_config_dir, home(), env)
  ctx.exit(await run(real, rest, env))
}) satisfies CommandFn
