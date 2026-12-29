import { spawn } from 'node:child_process'
import { resolve } from '../identity.ts'
import { claudeChildEnv } from '../claude.ts'
import { realBin } from '../harnesses.ts'
import { paths, home } from '../paths.ts'
import type { CommandFn, CommandCtx } from '../types.ts'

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

export default (async (_argv: string[], ctx: CommandCtx): Promise<void> => {
  const r = resolve(process.cwd(), { config: ctx.config })
  const identity = ctx.config.identities?.[r.id]
  if (!identity?.claude_config_dir) {
    console.error(`barrito: unknown identity "${r.id}" — run barrito doctor`)
    return ctx.exit(2)
  }
  const real = realBin('claude')
  if (!real) {
    console.error(`barrito: no real "claude" on PATH outside the shim dir (${paths.shims}); install Claude Code or check PATH order with: barrito doctor`)
    return ctx.exit(127)
  }
  ctx.exit(await run(real, ['auth', 'login'], claudeChildEnv(identity.claude_config_dir, home())))
}) satisfies CommandFn