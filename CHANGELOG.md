# Changelog

## [0.4.1] - 2026-12-18

Wire format re-verified against Devin CLI `3000.17.20` traffic.

- Bumped client metadata to `3000.17.20`.
- FIX: the `deepseek-v4-1-flash-1214` family (`none`/`low`/`high`/`max`) rejects
  the whole request with
  `invalid_argument: There is an issue with this request, please try a different model.`
  whenever a tool parameter schema has a string node carrying both `pattern` and
  `minLength`/`maxLength`. The message blames the model, but it is the schema:
  the same payload without those length keywords, or with `1017`/`pro`, succeeds.
  Tool schemas are now sanitized on the way out (the length keywords are dropped
  when a `pattern` is present) and every model accepts the same tool set. This
  hit any session with the Firecrawl MCP tools loaded, whose
  `includeDomains`/`excludeDomains` parameters use exactly that combination.
- Tool schemas are sent in two stages: if the upstream still answers
  `invalid_argument` before any content has streamed, the request is retried once with
  fully lean schemas (`leanParametersJson`), so an unexpected schema cannot fail a
  turn on its own.
- Model costs are read from the catalog price table (field 32: `Input`, `Cached input`,
  `Output` per 1M tokens) instead of being reported as zero. `CATALOG_SCHEMA` is bumped
  to 3 so caches without pricing refresh.
- `readFields` now surfaces `fixed32` fields (they were skipped), which the price table
  needs.
- Checked while reproducing the failure: `anyOf`, 12 KB schemas, deep nesting, `enum`,
  `minimum`/`maximum` and `minItems`/`maxItems` are all accepted; only
  `pattern` + `minLength`/`maxLength` on one node is rejected.

## [0.4.0] - 2026-12-10

Wire format re-verified against live Devin CLI `3000.17.16` traffic.

- Client metadata is `3000.17.16`.
- `maxTokens` is clamped to 128k like the CLI. The catalog advertises larger
  ceilings for some models (`gemini-4-neon-xhigh`: 1M, `deepseek-v4-1-flash-*`:
  384k) while the CLI sends `128000` for every model observed.
- `thread.turnIndex` is a per-session request counter, not an assistant-message
  count, and it survives a restart: counters are stored in
  `session-turns.json` next to the catalog cache. It is still omitted on the
  first turn, exactly like the CLI.
- Normal completions are recognized as `stop_reason = 4` instead of falling
  through the default branch.
- Response usage is documented field by field: `input` is the uncached prompt
  tokens, `output` the completion tokens, and `cacheWrite` / `cacheRead` the
  prompt cache counters. Field 6 is read but left out of every bucket.
- `adaptive` and `fusion-*` are dropped from the catalog. Both are routers with no
  provider of their own, and both are CLI-only: `adaptive` needs `AssignModel` to
  pick a model per request, fusion is two models prompting each other. Sending
  either one to `GetChatMessage` fails with `permission_denied: no API providers
  are available`.
- Documented the token refresh limitation: the CLI token exchange returns no
  refresh token.

## [0.3.0] - 2026-12-01

Wire format re-verified against Devin CLI `3000.15.14` traffic (live captures and replays).

- Bumped client metadata to `3000.15.14`.
- Catalog requests send the CLI capability list (metadata field 30). Without it the server
  returned 318 instead of 819 models. Review and internal helper models (`session-titler`,
  `swe-check`, ...) are hidden, and `adaptive` is now listed. Older catalog caches are refreshed.
- Requests go over HTTP/2 with the CLI's header set and order, without the `user-agent`,
  `accept-language` and `sec-fetch-mode` headers that `fetch` adds. Falls back to `fetch` when a
  custom fetch or a proxy env var is set.
- Chat requests carry the CLI session tag (field 28, `<user_id>:<adjective-noun>`). `user_id`
  comes from `GET api.devin.ai/v3/self` and is cached on disk.
- `maxTokens` is the model's catalog output ceiling (65536 for `swe-2-1`, 128000 for Claude),
  like the CLI.
- Tool-call streaming starts a new call when a frame names a different tool, even if the upstream
  id repeats, and keeps tool call ids unique.
- Prompt caching:
  - Cache breakpoints match the CLI: the latest real user message, plus the trailing tool result
    during a tool loop.
  - Thread, cascade and session ids are derived from the Pi session id. The thread id selects the
    backend deployment, so a resumed session reaches its warm cache again.
  - Thinking signature types (`anthropic`, `openai`, `gemini`, `sealed`) are recovered after a
    restart instead of being dropped, which used to change the replayed history.
  - Mid-conversation system messages are sent in place as context prompts, like the CLI's
    `<available_skills>`, instead of being folded into the system prompt, which used to
    invalidate the whole cached prefix.
- The user-turn marker (thread field 4) is sent whenever the transcript ends on a user prompt.
- Added the MIT `LICENSE` file.

## [0.2.2] - 2026-11-21

- Republished `0.2.1` to npm to fix missing tarball propagation.

## [0.2.1] - 2026-11-21

- Styled the OAuth callback page with a dark layout and embedded Devin logo.
- Added gallery preview image (`pi.image`) and `CHANGELOG.md` to the npm package.

## [0.2.0] - 2026-11-21

- Migrated imports and OAuth login flow from `@earendil-works/pi-ai/compat` to native
  `@earendil-works/pi-ai`.
- Added prompt caching breakpoints (`cacheControl`) on recent user and tool-result turns, plus
  `promptCache: { short: 300 }` on Claude models.
- Removed trailing synthetic `"Continue."` prompts after tool results and fixed parallel
  `toolCallId` matching.
- Parsed full model family metadata, real `maxOutputTokens`, reasoning flags, and thinking-toggle
  resolution from `GetCliModelConfigs`.
- Honored `model.baseUrl`, custom headers, `samplingParams`, and `allowNetwork: false` during
  offline catalog refresh.

## [0.1.1] - 2026-11-21

- Initial public release of the Devin subscription provider.
