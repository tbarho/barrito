import fsx from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { home as homeDir } from './paths.ts'
import type { Reader } from './types.ts'

type Fs = Pick<Reader, 'readFileSync'>
type Obj = Record<string, unknown>

// Claude Code picks its login by whether CLAUDE_CONFIG_DIR is SET, not by the path: unset →
// ~/.claude.json + keychain "Claude Code-credentials"; set (even to ~/.claude) → <dir>/.claude.json
// + "Claude Code-credentials-<sha256(dir)[:8]>", a separate login. So the default dir is reached
// only by leaving the variable unset — the shim unsets it, and this mirrors that.
export const isDefault = (dir: string, home: string = homeDir()): boolean => !!dir && path.resolve(dir) === path.join(home, '.claude')

// the env a shim exports for a config dir: '' means unset
export const configDirEnv = (dir: string, home: string = homeDir()): string => isDefault(dir, home) ? '' : dir

export const loginCommand = (dir: string, short: (p: string) => string = (p) => p, home: string = homeDir()): string =>
  isDefault(dir, home) ? 'env -u CLAUDE_CONFIG_DIR claude' : `CLAUDE_CONFIG_DIR=${short(dir)} claude`

export const claudeLoginCmd = (id: string): string => `BARRITO_IDENTITY=${id} barrito login`

export type ClaudeAuth = { loggedIn: boolean; loginExpiresAt: string | null }

// child env for a config dir: default dir must leave CLAUDE_CONFIG_DIR unset, not empty
export const claudeChildEnv = (dir: string, home: string = homeDir(), base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const env = { ...base }
  const d = configDirEnv(dir, home)
  if (d === '') delete env.CLAUDE_CONFIG_DIR
  else env.CLAUDE_CONFIG_DIR = d
  return env
}

const MS_DAY = 86_400_000

export const loginExpiryWarn = (loginExpiresAt: string | null, now = Date.now()): boolean =>
  loginExpiresAt != null && Number.isFinite(Date.parse(loginExpiresAt)) && Date.parse(loginExpiresAt) - now < MS_DAY

export const formatLoginExpiry = (loginExpiresAt: string | null): string => {
  if (!loginExpiresAt) return '—'
  const ms = Date.parse(loginExpiresAt) - Date.now()
  if (!Number.isFinite(ms)) return loginExpiresAt
  if (ms <= 0) return 'expired'
  const h = Math.floor(ms / 3_600_000)
  if (h < 48) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

type AuthSpawn = (bin: string, args: string[], opts: { encoding: 'utf8'; env: NodeJS.ProcessEnv; timeout: number }) => { status: number | null; stdout: string }

export const authStatus = (
  dir: string,
  { home = homeDir(), env = process.env, bin, spawn = spawnSync as AuthSpawn, timeoutMs = 5000 }: {
    home?: string
    env?: Record<string, string | undefined>
    bin?: string | null
    spawn?: AuthSpawn
    timeoutMs?: number
  } = {},
): ClaudeAuth => {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { loggedIn: true, loginExpiresAt: null }
  if (!bin) return { loggedIn: false, loginExpiresAt: null }
  const res = spawn(bin, ['auth', 'status'], {
    encoding: 'utf8',
    env: claudeChildEnv(dir, home, env as NodeJS.ProcessEnv),
    timeout: timeoutMs,
  })
  const loggedIn = res.status === 0
  let loginExpiresAt: string | null = null
  try {
    const j = JSON.parse(res.stdout ?? '') as Record<string, unknown>
    loginExpiresAt = typeof j.loginExpiresAt === 'string' ? j.loginExpiresAt : j.loginExpiresAt === null ? null : null
  } catch {}
  return { loggedIn, loginExpiresAt }
}

const files = (dir: string, home: string): string[] => [
  isDefault(dir, home) ? path.join(home, '.claude.json') : path.join(dir, '.claude.json'),
  path.join(dir, '.credentials.json'),
]

const read = (fs: Fs, file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const prop = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Obj)[key] : undefined)

export const account = (
  dir: string,
  { home = homeDir(), fs = fsx, env = process.env }: { home?: string; fs?: Fs; env?: Record<string, string | undefined> } = {},
): { loggedIn: boolean; email: string | null; uuid: string | null } => {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { loggedIn: true, email: null, uuid: null } // CI: token in env, no ~/.claude.json
  const oauth = files(dir, home).reduce<unknown>((memo, file) => memo ?? prop(read(fs, file), 'oauthAccount') ?? null, null)
  return {
    loggedIn: oauth != null,
    email: (prop(oauth, 'emailAddress') ?? null) as string | null,
    uuid: (prop(oauth, 'accountUuid') ?? null) as string | null,
  }
}
