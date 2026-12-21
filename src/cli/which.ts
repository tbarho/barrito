import { parseArgs } from 'node:util'
import { resolve } from '../identity.ts'
import { auth, codexOf, gates, plan } from '../codex.ts'
import { tilde } from '../ui.ts'
import type { CodexConfig, CommandCtx, CommandFn } from '../types.ts'

export const paid = (c: CodexConfig): string =>
  c.allow_gateway ? `allowed with --gateway ($${c.daily_gateway_usd.toFixed(2)}/day${c.gateway_model ? `, ${c.gateway_model}` : ''})` : 'disabled'

export default (async (argv: string[], ctx: CommandCtx): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean' }, harness: { type: 'string' } },
  })
  const r = resolve(positionals[0] ?? process.cwd(), { config: ctx.config })
  const identity = ctx.config.identities?.[r.id]
  const codex = values.harness === 'codex' && identity ? codexOf(identity) : null
  if (values.json) return ctx.print(JSON.stringify(codex ? { ...r, codex } : r))
  const wording = {
    env: 'env BARRITO_IDENTITY',
    remote: `remote ${r.detail}`,
    path: `path ${r.detail}`,
    default: 'default',
  }[r.rule]
  ctx.print(`${r.id}  ← ${wording}`)
  if (!codex) return
  ctx.print(`Harness:       codex`)
  ctx.print(`Home:          ${tilde(codex.home)}`)
  ctx.print(`Provider:      ${codex.mode === 'disabled' ? 'disabled' : 'ChatGPT subscription'}`)
  ctx.print(`Paid Gateway:  ${paid(codex)}`)
  const dir = positionals[0] ?? process.cwd()
  const p = plan({ config: ctx.config, cwd: dir, args: [] })
  ctx.print(`Login:         ${auth(codex.home).mode}`)
  ctx.print(`Launch:        ${p.ok ? 'ok' : `blocked (${p.reason})`}`)
  const fix = codex.allow_gateway ? gates(r.id, codex) : null
  if (fix) ctx.print(fix)
}) satisfies CommandFn
