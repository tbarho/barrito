# Changelog

## 1.1.0 (unreleased)

### Codex, per repository, on the right account

barrito now picks the right Codex home and ChatGPT login for each repository. Personal repos use your personal ChatGPT subscription, work repos use your work one, and nothing is billed to the Vercel AI Gateway unless you ask for it.

**Migration warning: Codex no longer goes through the paid Gateway by default.**

Before 1.1.0, the `codex` shim exported `OPENAI_BASE_URL` and `OPENAI_API_KEY=barrito:<id>`, so Codex quietly sent every request to your Vercel AI Gateway key. From 1.1.0:

- Codex runs on its own native ChatGPT login, in a separate home per identity (`CODEX_HOME`, default `~/.codex-<identity>`). Your existing `~/.codex` is never adopted automatically.
- Each identity needs a one-time login. Run `BARRITO_IDENTITY=<id> barrito exec codex -- login` from any directory (headless: add `--device-auth`), then check with `BARRITO_IDENTITY=<id> barrito exec codex -- login status`. `barrito init` and `barrito doctor` print a note when `~/.codex` holds a login or config that no identity uses.
- If a home has no ChatGPT login, or holds an API key login, Codex does not start. You get the exact command to fix it. barrito never switches to paid access instead.
- Paid Gateway access for Codex needs two things: `allow_gateway = true` with a daily budget and model in `[identities.<id>.codex]`, and `--gateway` on that launch (`barrito exec codex --gateway -- …`). `barrito init --yes` and `barrito ci` never turn it on.
- Old `codex` shims refuse to run and tell you to regenerate them. Run `barrito shim codex` (or `barrito init`) after upgrading. Do not restore an old shim from a backup: it would bring back the silent Gateway routing.
- The old route `/gateway/v1/responses` with a `barrito:<id>` handle is now refused.

### Added

- `barrito status` shows live Codex subscription quota per logged-in identity (`5h 5% · 7d 3%`) via the experimental `codex app-server --stdio`, with an `unknown` fallback.
- `[identities.<id>.codex]` config: `home`, `mode` (`subscription` or `disabled`), `allow_gateway`, `daily_gateway_usd`, `gateway_model`. Invalid values are rejected when the config loads.
- Managed `codex` shim that runs `barrito exec codex -- "$@"`, so the shim and `barrito exec codex` share one launch policy.
- Launch safety checks: inherited OpenAI, Codex and Gateway credentials are removed from the Codex environment; the native provider and file login store are pinned; provider overrides (`-c model_provider…`, `--oss`, `--local-provider`, and Codex profiles via `-p`, `--profile` or `-c profile…`) are refused; two identities sharing one Codex home (symlinks included) are refused; an inherited `BARRITO_IDENTITY` that contradicts the repo's rules is refused; `-C <dir>` resolves the identity of the target repo.
- Paid Codex routing: a dedicated `POST /v1/responses` route that forwards Responses requests to Vercel AI Gateway over HTTP and SSE, unchanged (no token savers applied), with client and upstream cancellation and no retries of billable requests.
- Short-lived paid grants issued over a local control channel, bound to one identity and its configured model, revoked when Codex exits.
- Fail-closed daily budget per identity in `codex-spend.json` (millionths of a dollar): a worst-case reservation before each request, settlement from real usage, unknown usage kept as spent, crashed-router reservations kept as spent, and every paid request refused if the file is unreadable or cannot be saved.
- `barrito which --harness codex` (with `Login:` and `Launch: ok | blocked (<reason>)`), a CODEX table in `barrito status`, Codex checks in `barrito doctor` (version, login per home, distinct homes, shared ChatGPT account, paid policy, stale shim) and `barrito logs --harness codex`.
- Codex launch, exit and paid request log lines with `h=codex` and `cost_usd=` (`na` for subscription, `unknown` when usage never arrived). Prompts, bodies, headers and tokens are never logged.
- `GET /status` gains an additive `codex` block. Existing fields are unchanged.
- Clearer Codex errors: every missing paid Gateway setting is listed at once with a paste-ready `[identities.<id>.codex]` snippet; a refused grant prints the router's reason, says when the router runs an older config, and tells a stopped router apart from one that predates paid Codex; an unknown `BARRITO_IDENTITY` or a missing config file is named (also in `barrito doctor`); `barrito exec codex -- --gateway` explains the right order; `barrito logs --harness` accepts only `codex`.

### Changed

- OpenAI usage with cached input tokens (`prompt_tokens_details` / `input_tokens_details`) is no longer counted twice: cached tokens are priced only at the cache-read rate. API spend estimates for OpenAI Chat Completions traffic with prompt caching go down slightly.
- Cached input tokens for a model whose catalog entry has no cache-read price are now priced at the full input rate instead of free. This applies to `spend.json` and to paid Codex budgets.
- The router parses `catalog.json` once per change instead of once per priced request.
- `barrito exec <bin> --help` now passes `--help` to the tool instead of printing barrito's help.

### Unchanged

- Claude Code routing, `tiers.json`, OpenCode and cursor-agent behave as before. A Claude fallback chain or pin never applies to Codex.
- The `spend.json` format is unchanged. Paid Codex usage is recorded in it alongside other Gateway spend, so it shows in `API TODAY`; the separate Codex budget lives in `codex-spend.json`.

### Known limits

- Subscription quota in `barrito status` comes from the experimental `codex app-server --stdio` and shows `unknown` if Codex is missing, slow (2.5s) or returns something unexpected.
- The paid budget is a local estimate. Keep a spending limit on the Vercel team as the hard backstop.
- Paid Codex has not yet been smoke-tested against the live Gateway; pick a `gateway_model` that Vercel serves on `/v1/responses` and run one small authorized test first.
