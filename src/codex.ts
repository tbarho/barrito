import fs from 'node:fs'
import path from 'node:path'
import { expand, paths } from './paths.ts'
import { resolve } from './identity.ts'
import { tilde } from './ui.ts'
import type { CodexConfig, CodexLaunch, Config, Identity, Resolution } from './types.ts'

export type Auth = 'chatgpt' | 'apikey' | 'none' | 'unknown'

// inherited variables that could redirect Codex auth/provider or leak another credential into it
export const UNSET = [
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT',
  'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_SQLITE_HOME', 'CODEX_AUTHAPI_BASE_URL',
  'AI_GATEWAY_API_KEY', 'VERCEL_AI_GATEWAY_BASE_URL', 'BARRITO_HANDLE', 'BARRITO_CODEX_TOKEN',
]

// subcommands that manage login or print help never need a stored login
const NO_LOGIN = new Set(['login', 'logout', 'help', 'completion', 'doctor', 'features', '-h', '--help', '-V', '--version'])
const PROVIDER_KEY = /^(model_providers?|openai_base_url|chatgpt_base_url|cli_auth_credentials_store|profiles?)\b/
// native options that take a value; the value is never the subcommand (-p/--profile is refused before this)
const VALUED = new Set(['-c', '--config', '-C', '--cd', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval', '-i', '--image'])

export const subcommand = (args: string[]): string => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (VALUED.has(a)) i++
    else if (!a.startsWith('-')) return a
  }
  return ''
}

// Codex login commands are identity-bound so they work from any directory
export const loginCmd = (id: string, sub = 'login'): string => `BARRITO_IDENTITY=${id} barrito exec codex -- ${sub}`

export const unknownAuth = (id: string, home: string): string =>
  `Run: ${loginCmd(id, 'logout')}, then ${loginCmd(id)} (or inspect ${tilde(home)}/auth.json)`

// every missing paid Gateway setting as one paste-ready fix, or null when the config allows paid Codex
export const gates = (id: string, c: CodexConfig): string | null => {
  const missing = [!c.allow_gateway && 'allow_gateway', !(c.daily_gateway_usd > 0) && 'daily_gateway_usd', !c.gateway_model && 'gateway_model'].filter(Boolean)
  if (!missing.length) return null
  return [
    `barrito: paid Gateway for ${id} is missing ${missing.join(', ')}. Set in ${tilde(paths.config)}:`,
    '',
    `[identities.${id}.codex]`,
    'allow_gateway = true',
    `daily_gateway_usd = ${c.daily_gateway_usd > 0 ? c.daily_gateway_usd : 5}`,
    `gateway_model = ${JSON.stringify(c.gateway_model ?? 'openai/gpt-5')}`,
    '',
    'then restart the router.',
  ].join('\n')
}

// why an identity resolved to nothing: no config at all, or a BARRITO_IDENTITY nobody configured
export const missing = (config: Pick<Config, 'identities'>, r: Resolution): string => {
  const known = Object.keys(config.identities)
  if (!known.length) return `barrito: no ${fs.existsSync(paths.config) ? 'identities in config' : 'config'} at ${tilde(paths.config)}; run barrito init`
  if (r.rule === 'env') return `barrito: BARRITO_IDENTITY=${r.id} is not configured (known: ${known.join(', ')}); unset it`
  return `barrito: unknown identity "${r.id}". Run barrito doctor.`
}

// ~/.codex is never used implicitly; a note when it holds a login or config no identity points at
export const orphan = (config: Pick<Config, 'identities'>): string | null => {
  const home = expand('~/.codex')
  if (!['auth.json', 'config.toml'].some((f) => fs.existsSync(path.join(home, f)))) return null
  const used = Object.entries(config.identities).some(([id, i]) => canonical(codexOf({ ...i, id }).home) === canonical(home))
  if (used) return null
  return `${tilde(home)} holds a Codex login or config that barrito does not use automatically. To use it for one identity, set home = "~/.codex" under [identities.<id>.codex], or copy ${tilde(home)}/config.toml into that identity's Codex home.`
}

export const codexOf = (identity: Pick<Identity, 'id' | 'codex'>): CodexConfig => ({
  mode: 'subscription',
  allow_gateway: false,
  daily_gateway_usd: 0,
  ...identity.codex,
  home: expand(identity.codex?.home ?? `~/.codex-${identity.id}`),
})

// realpath of the longest existing prefix, so not-yet-created homes and symlink aliases compare equal
export const canonical = (p: string): string => {
  try { return fs.realpathSync(p) } catch {}
  const parent = path.dirname(p)
  return parent === p ? p : path.join(canonical(parent), path.basename(p))
}

// another identity whose Codex home is the same directory, or null
export const twin = (config: Pick<Config, 'identities'>, id: string): string | null => {
  const mine = config.identities[id]
  if (!mine) return null
  const home = canonical(codexOf({ ...mine, id }).home)
  return Object.entries(config.identities).find(([other, i]) => other !== id && canonical(codexOf({ ...i, id: other }).home) === home)?.[0] ?? null
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// reads only auth_mode / presence of fields from auth.json; secret values never leave this function
export const auth = (home: string, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): { mode: Auth; account: string | null } => {
  let text: string
  try { text = read(path.join(home, 'auth.json')) } catch { return { mode: 'none', account: null } }
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { mode: 'unknown', account: null } }
  if (!isObj(raw)) return { mode: 'unknown', account: null }
  const tokens = isObj(raw.tokens) ? raw.tokens : null
  const account = typeof tokens?.account_id === 'string' ? tokens.account_id : null
  const m = raw.auth_mode
  if (m === 'chatgpt' || m === 'chatgptAuthTokens') return { mode: 'chatgpt', account }
  if (m === 'apikey') return { mode: 'apikey', account: null }
  if (m !== undefined && m !== null) return { mode: 'unknown', account: null }
  if (tokens) return { mode: 'chatgpt', account }
  if (typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY) return { mode: 'apikey', account: null }
  return { mode: 'unknown', account: null }
}

// provider-affecting native args are rejected; -C/--cd names the repo the identity must come from
export const inspect = (args: string[]): { error: string | null; cd: string | null } => {
  let cd: string | null = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a === '--oss' || a === '--local-provider' || a.startsWith('--local-provider=')) return { error: `${a} selects another provider`, cd }
    if (a === '-p' || a === '--profile' || a.startsWith('--profile=')) return { error: `${a.split('=')[0]} selects a Codex profile, which can override the provider`, cd }
    const conf = a === '-c' || a === '--config' ? args[++i] ?? '' : a.startsWith('--config=') ? a.slice(9) : a.startsWith('-c') && a.length > 2 ? a.slice(2) : null
    if (conf !== null && PROVIDER_KEY.test(conf.trim())) return { error: `-c ${conf.split('=')[0]} overrides the provider or login store`, cd }
    if (a === '-C' || a === '--cd') cd = args[++i] ?? null
    else if (a.startsWith('--cd=')) cd = a.slice(5)
  }
  return { error: null, cd }
}

export const env = (id: string, home: string): Pick<CodexLaunch, 'env' | 'unset'> => ({
  env: { BARRITO_IDENTITY: id, CODEX_HOME: home },
  unset: UNSET,
})

export type Plan =
  | { ok: true; launch: CodexLaunch; codex: CodexConfig; auth: Auth; rule: Resolution }
  | { ok: false; id: string; reason: string; error: string }

export interface PlanOpts {
  config: Config
  cwd: string
  args: string[]
  gateway?: boolean
  env?: NodeJS.ProcessEnv
  who?: (dir: string, env: NodeJS.ProcessEnv) => Resolution
  read?: (f: string) => string
}

// the one Codex launch policy: barrito exec codex and the managed shim both land here
export const plan = ({ config, cwd, args, gateway = false, env: penv = process.env, who, read }: PlanOpts): Plan => {
  const find = who ?? ((dir: string, e: NodeJS.ProcessEnv) => resolve(dir, { config, env: e }))
  const no = (id: string, reason: string, error: string): Plan => ({ ok: false, id, reason, error })
  const legacy = config.harness?.codex
  if (legacy?.env || legacy?.level) return no('-', 'legacy_config', 'barrito: [harness.codex] sets env/level, which would bypass Codex login policy. Remove those keys (bin is fine).')
  const bad = inspect(args)
  if (bad.error) return no('-', 'provider_override', `barrito: ${bad.error}; barrito manages the Codex provider. No Codex session was started.`)

  const dir = bad.cd ? path.resolve(cwd, bad.cd) : cwd
  const r = find(dir, penv)
  const sub = subcommand(args)
  // login/logout touch only the identity's home, so an explicit BARRITO_IDENTITY may run them from any repo
  if (r.rule === 'env' && sub !== 'login' && sub !== 'logout') {
    // a nested launch inherits BARRITO_IDENTITY; the repo's own rules must agree with it
    const own = find(dir, { ...penv, BARRITO_IDENTITY: '' })
    if (own.rule !== 'default' && own.id !== r.id) {
      return no(r.id, 'identity_conflict', `barrito: BARRITO_IDENTITY=${r.id} but ${dir} belongs to ${own.id} (${own.rule} ${own.detail}). Unset BARRITO_IDENTITY or run from the right repo.`)
    }
  }
  const identity = config.identities[r.id]
  if (!identity) return no(r.id, 'unknown_identity', missing(config, r))
  const codex = codexOf(identity)
  if (codex.mode === 'disabled') return no(r.id, 'disabled', `barrito: Codex is disabled for ${r.id} (identities.${r.id}.codex.mode).`)
  const other = twin(config, r.id)
  if (other) return no(r.id, 'home_conflict', `barrito: ${r.id}: Codex home ${tilde(codex.home)} is also ${other}'s home.\nConfigure a distinct identities.${r.id}.codex.home.\nNo Codex session was started.`)

  if (gateway) {
    const fix = gates(r.id, codex)
    if (fix) return no(r.id, !codex.allow_gateway ? 'gateway_disabled' : !(codex.daily_gateway_usd > 0) ? 'no_budget' : 'no_model', `${fix}\nNo upstream request was sent.`)
    if (r.rule === 'default') return no(r.id, 'default_identity', `barrito: ${dir} matched no identity rule (default ${r.id}); paid Gateway needs a repo that matches a remote or path rule.\nNo upstream request was sent.`)
    const port = Number(penv.BARRITO_PORT ?? config.port)
    const provider = `model_providers.barrito={name="barrito",base_url="http://127.0.0.1:${port}/v1",env_key="BARRITO_CODEX_TOKEN",wire_api="responses",supports_websockets=false}`
    return {
      ok: true, codex, auth: 'unknown', rule: r,
      launch: {
        identity: r.id, mode: 'gateway', home: codex.home,
        ...env(r.id, codex.home),
        args: ['-c', provider, '-c', 'model_provider="barrito"', '-c', `model=${JSON.stringify(codex.gateway_model)}`, '-c', 'cli_auth_credentials_store="file"', ...args],
      },
    }
  }

  const a = auth(codex.home, read).mode
  if (!NO_LOGIN.has(sub) && !args.some((x) => NO_LOGIN.has(x) && x.startsWith('-'))) {
    if (a === 'none') return no(r.id, 'login_required', `barrito: ${r.id} has no ChatGPT login in ${tilde(codex.home)}\nRun: ${loginCmd(r.id)}   (headless: ${loginCmd(r.id, 'login --device-auth')})\nPaid Gateway was not used.`)
    if (a === 'apikey') return no(r.id, 'apikey_login', `barrito: ${tilde(codex.home)} holds an OpenAI API key login, which is billed separately from ChatGPT.\nRun: ${loginCmd(r.id, 'logout')}, then ${loginCmd(r.id)}\nPaid Gateway was not used.`)
    if (a === 'unknown') return no(r.id, 'unknown_auth', `barrito: cannot tell how ${tilde(codex.home)} is logged in, so Codex was not started.\n${unknownAuth(r.id, codex.home)}\nPaid Gateway was not used.`)
  }
  return {
    ok: true, codex, auth: a, rule: r,
    launch: {
      identity: r.id, mode: 'subscription', home: codex.home,
      ...env(r.id, codex.home),
      // pin the native provider and file-backed login so repo config or a shared OS keyring can't cross identities
      args: ['-c', 'model_provider="openai"', '-c', 'cli_auth_credentials_store="file"', ...args],
    },
  }
}
