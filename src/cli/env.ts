import { parseArgs } from 'node:util'
import { paths } from '../paths.ts'
import { resolve, peek } from '../identity.ts'
import { find, envFor, realBin } from '../harnesses.ts'
import { codexOf, env as codexEnv, twin } from '../codex.ts'
import type { CommandFn, CommandCtx } from '../types.ts'

const quote = (v: string): string => `'${String(v).replaceAll("'", "'\\''")}'`

export default (async (argv: string[], ctx: CommandCtx): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { shell: { type: 'boolean' }, harness: { type: 'string' }, self: { type: 'string' } },
  })
  const cwd = positionals[0] ?? process.cwd()
  const config = ctx.config
  const shell = values.shell
  const fail = (code: number, msg: string): void => {
    console.error(msg)
    if (shell) ctx.print(`exit ${code}`) // so `eval "$(barrito env --shell …)"` exits too
    return ctx.exit(code)
  }

  const name = values.harness ?? 'claude'
  const harness = find(name, config)
  if (!harness) return fail(2, `barrito: unknown harness "${name}"`)

  // pre-Codex-policy shims eval this and exec codex directly, skipping login and provider checks
  if (harness.name === 'codex' && values.self) return fail(2, 'barrito: this codex shim is out of date and would bypass Codex login policy. Run: barrito shim codex')

  const r = resolve(cwd, { config })
  const identity = config.identities?.[r.id]
  if (!identity || (harness.level === 'full' && !identity.claude_config_dir)) {
    return fail(2, `barrito: unknown identity "${r.id}" — run barrito doctor`)
  }

  const real = realBin(harness.bin, { self: values.self })
  if (!real) {
    return fail(127, `barrito: no real "${harness.bin}" on PATH outside the shim dir (${paths.shims}); install it or check PATH order with: barrito doctor`)
  }

  const other = harness.name === 'codex' ? twin(config, r.id) : null
  if (other) return fail(2, `barrito: ${r.id}'s Codex home is shared with ${other}; configure a distinct identities.${r.id}.codex.home`)
  // '' = unset below; Codex env never carries a credential or a paid grant
  const codex = harness.name === 'codex' ? codexEnv(r.id, codexOf(identity).home) : null
  const vars = codex ? { ...Object.fromEntries(codex.unset.map((k) => [k, ''])), ...codex.env } : envFor(harness, identity, { config })
  const env: Record<string, string> = { ...vars, BARRITO_REAL_BIN: real }
  if (process.env.BARRITO_DEBUG === '1') {
    console.error(`barrito: ${r.id} ← ${r.rule} ${r.detail}`)
    console.error(`barrito: ${Object.keys(env).sort().map((k) => `${k}=<redacted:${String(env[k]).length}>`).join(' ')}`)
  }

  const out = Object.keys(env)
    .sort()
    // '' = unset: an empty CLAUDE_CONFIG_DIR still counts as set in parts of Claude Code
    .map((k) => (shell ? (env[k] === '' ? `unset ${k}` : `export ${k}=${quote(env[k]!)}`) : `${k}=${env[k]}`))
    .join('\n')
  if (out) ctx.print(out)
  if (codex) return // managed Codex launches never start paid Graft summaries

  try {
    const graft = await import('../graft.ts')
    if (!graft.ensure) return
    const entry = peek(cwd, { config })
    graft.ensure(cwd, {
      config,
      ...(entry && { git: () => (entry.top ? `${entry.top}\n${entry.commonDir}` : null) }),
    })
  } catch {}
}) satisfies CommandFn
