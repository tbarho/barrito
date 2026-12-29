// Usage text per command; the dispatcher derives its command list from these keys
// and prints them for `<command> --help` before importing the command.

export const usage: Record<string, string> = {
  init: `usage: barrito init [--dry-run] [--yes]

Create-next-app-style wizard: detect harnesses and identities, check logins and
keychain items, pick the Max fallback chain, graft repos, then write config,
shims, service and statusline. Re-running edits the existing setup — it never
duplicates. Prints a diff before writing anything.

  barrito init              # interactive
  barrito init --dry-run    # show the diff, write nothing`,
  status: `usage: barrito status [--json] [--markdown]

Tier per identity, Max 5h/7d utilization, reset times and API spend today,
plus Claude login and expiry per identity (from \`claude auth status\`).
--json dumps the raw router payload; --markdown renders the same table for step
summaries.

  barrito status --markdown`,
  which: `usage: barrito which [path] [--json] [--harness codex]

Identity for a path and the rule that matched (env, remote, path, default).
Defaults to the current directory. --harness codex adds the Codex home,
provider and paid Gateway policy.

  barrito which ~/Code/acme
  barrito which --harness codex`,
  doctor: `usage: barrito doctor [--json]

Check PATH order, shims, router/service health, logins, keychain items, model
catalog freshness, and hosts that need a restart. Claude login uses
\`claude auth status\`, not just ~/.claude.json. Exits non-zero on any ✗.

  barrito doctor --json`,
  login: `usage: barrito login

Run Claude Code sign-in for the resolved identity, with the same
CLAUDE_CONFIG_DIR handling the claude shim uses (unset for ~/.claude).

  barrito login
  BARRITO_IDENTITY=work barrito login`,
  keychain: `usage: barrito keychain own
       barrito keychain backups
       barrito keychain restore <service> [--from <ts>]

own:

Copy every keychain item the config references that barrito doesn't own (items
made by other tools, e.g. the Vercel CLI) into barrito-owned items named
"barrito: <slot> <identity>" (account "barrito", /usr/bin/security trusted at
creation, secret on stdin only), then point the config's slots at the copies.
Creation never asks and reads never prompt again. macOS asks once per key —
click Allow. The originals are never modified or deleted, so the tools that
made them keep working; re-runs plan nothing. Linux: no-op. Never prints
secret values.

backups: list barrito's backup items — names and timestamps, never values.
Every time barrito overwrites an existing keychain item it first copies the old
value into "barrito backup: <service> <ts>" inside the keychain (never on disk;
a file: secret gets a 0600 sibling "<file>.barrito-bak-<ts>"). The newest 3 per
item are kept.

restore: put one item back from its newest backup, or the one taken at --from
<ts>. The value being replaced is itself backed up first; the used backup item
is then deleted.

  barrito keychain own
  barrito keychain backups
  barrito keychain restore "barrito: gateway work" --from 2026-10-02T14:05`,
  history: `usage: barrito history sync [--apply] [--json] [--include-unknown <identity>]

Claude Code keeps session history and per-project memory under
<claude_config_dir>/projects/<encoded cwd>/, so a project whose sessions sit in
another identity's dir is invisible to /resume there. sync recovers each project
dir's original cwd (the session file's cwd, else the decoded dir name) and
resolves its identity exactly like the router: remote, then path, then default.
Deleted worktrees are traced by session metadata (emdash/Conductor worktree
name, git branch) to a known repo; anything still ambiguous is unknown — never
guessed.

Dry run by default: lists each from → to pair with its projects, session count,
memory and how it resolved. --apply COPIES (never moves or deletes) into the
target identity's projects/: a destination file with identical size + mtime is
skipped, a differing one is never overwritten (reported as a conflict), mtimes
are preserved, memory/ comes along. Re-running copies nothing.
--include-unknown <identity> copies the unknowns there too.

  barrito history sync
  barrito history sync --apply`,
  pin: `usage: barrito pin <identity> <max|model>

Identity-wide default for every session. 'max' never falls back — quota errors
surface instead. A model can be a full gateway id or a short suffix; short names
resolve against the cached catalog, preferring the identity's fallback chain,
then the model picker. Ambiguous or unknown short names exit 2.

  barrito pin personal glm-5.3   # stay cheap even after reset
  barrito pin work max            # never fall back`,
  unpin: `usage: barrito unpin <identity>

Clear the identity-wide pin; the tier state machine decides again per request.

  barrito unpin personal`,
  set: `usage: barrito set <identity> [rtk on|off] [caveman off|lite|full|ultra] [--reset]

Per-identity token savers. rtk compresses noisy tool output before it hits the
model (needs the rtk binary); caveman asks the model for terser replies. --reset
returns the identity to the config defaults.

  barrito set personal rtk on caveman ultra
  barrito set work --reset`,
  models: `usage: barrito models [sync [--dry-run] [--all] [--json] | search <q> | add <id> | rm <id>]

sync rewrites the Claude Code model picker from the gateway catalog by your
rules; search browses with prices (no write); add pins one model; rm drops one.

  barrito models sync --dry-run
  barrito models search glm`,
  graft: `usage: barrito graft [add|rm|build] [path] [--summaries] [--json]

Repo checklist: add wires and builds a repo's graphs (optionally with
summaries), rm removes it, build rebuilds. Defaults to the current directory.

  barrito graft add ~/Code/acme/web --summaries`,
  shim: `usage: barrito shim [harness…] [--dir <path>] [--force]

(Re)generate shims for built-in or config-defined harnesses. With no arguments,
every known harness. Shims exec the real binary with its identity applied.

  barrito shim mybot`,
  exec: `usage: barrito exec <bin> [--] [args…]
       barrito exec codex [--gateway] [--] [codex args…]

Run any binary with its identity applied — what shims call. A single -- right
after the bin is stripped so leading flags pass through untouched.

Codex runs on the identity's own ChatGPT login in its own CODEX_HOME
(default ~/.codex-<identity>). It stops with a login hint instead of ever
falling back to paid access. --gateway asks the router for a paid Vercel AI
Gateway session; it needs codex.allow_gateway, a daily budget and a
gateway_model in config.

  barrito exec claude -- -p "fix it"
  barrito exec codex -- login
  barrito exec codex --gateway -- exec "review this change"`,
  env: `usage: barrito env [--shell] [--harness <name>] [path]

Print the environment for a path's identity; --shell emits export lines (and
\`exit n\` on failure) for eval. direnv users: eval "$(barrito env --shell)".

  barrito env --shell`,
  logs: `usage: barrito logs [-f] [-n <lines>] [--harness codex]

Tail the router log — one line per request, no headers or bodies. -f follows
(rotation-safe); -n tails fewer lines. --harness codex keeps only Codex launch
and paid Responses lines.

  barrito logs -f
  barrito logs --harness codex -n 20`,
  serve: `usage: barrito serve [--detach]

Run the router in the foreground (the service runs this). --detach backgrounds
it with a pidfile for containers and hosts without a service manager.

  barrito serve --detach`,
  stop: `usage: barrito stop

Stop a detached router (pidfile). A service-managed router is not ours to
kill — this says how to stop it instead. \`barrito ci stop\` does the same for CI.

  barrito stop`,
  ci: `usage: barrito ci [--identity …] [--gateway-key env:…] [--fallback …] [--port …] [--config <file>]
       barrito ci stop

GitHub Actions setup/teardown. Writes shims to $GITHUB_PATH and router env to
$GITHUB_ENV, starts the router detached and waits for /health. stop writes
\`status --markdown\` into $GITHUB_STEP_SUMMARY and tears down.

  barrito ci --identity work --gateway-key env:WORK_GATEWAY_KEY`,
  statusline: `usage: barrito statusline [--append <command>]

Claude Code statusline hook: reads the stdin JSON and prints one line — the
session's model first, then what actually answers (tier, Max usage, API spend,
reset). Never throws. --append runs another statusline first and puts its
output before ours.

ASCII only (tmux-safe): parts are " | "-separated, a reroute shows as
"Opus 5.5 > GLM 5.3", no emoji or box glyphs ever.

  barrito statusline --append their-statusline`,
  uninstall: `usage: barrito uninstall [--restore [--from <ts>]] [--list-backups] [--yes]

Remove the service, shims and settings fragments. --restore puts the backed-up
setup back instead of leaving a bare machine — files, launchd, and every keychain
item barrito overwrote (from its in-keychain backup, which is then deleted; a
missing backup is skipped with a warning).

  barrito uninstall --restore`,
}
