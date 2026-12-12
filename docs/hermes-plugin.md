# Hermes plugin installation and compatibility

The plugin is version **0.1.0** and requires **Hermes >=0.20.1**.
That is the historical API floor, not live acceptance on every intervening
release. Recorded live checks used Hermes source
`cdf7ea4d0893e3cdd4ea9b2c12a554bda1164dd8`.

## Install

The plugin is listed in the official Hermes plugin catalog (merged
2026-12-11, PR #161061, merge `541b1c09…`, pinned source
`3355b1fa681b1229090a48b5a2721b5edf597ee3`):

```sh
hermes plugins install session-navigation
hermes plugins enable manage-context
hermes config set plugins.entries.manage-context.settings.enabled true
```

Catalog key vs manifest ID: the catalog installs under the key
`session-navigation`, while the plugin manifest ID is `manage-context` —
hence `install session-navigation` but `enable manage-context`.

Direct-Git install of the public repository at a reviewed commit:

```sh
hermes plugins install pureliture/session-navigation/hermes-plugin --ref <REVIEWED_40_CHAR_SHA> --no-enable
hermes plugins enable manage-context
hermes config set plugins.entries.manage-context.settings.enabled true
```

Do this in the intended Hermes profile. Host activation and the plugin's
`settings.enabled` are separate; the latter defaults to false. Profile-isolated
storage is the default (`share_with_paseo` defaults to `false`). Start a new
session after enabling. Fully restart Hermes **and its gateway** after updating:
a reload cannot replace already imported Python modules.

### What you get (`manage_context` tools & `/nav`)

Five tools are registered:

- `manage_context({tool_call_ids: [...], action: "auto"|"hide"|"summarize", keep_lines?: [...]})`
  — batch-clean agent-chosen tool results (`auto` = session-LLM summary with rule fallback,
  `hide` = rules only, `summarize` = session LLM; `keep_lines` keeps single-line substrings visible, hide only).
- `list_context_items({})` — list stored results; `list_context_items({view: "candidates"})`
  discovers visible cleanup IDs (optional `query`/`limit`, default limit 30).
- `hide_context` — rule-hide one tool result.
- `summarize_context` — LLM-summarize one tool result via the session model.
- `unhide_context` — restore the exact original by item id, without rerunning the host tool.

`/nav` is the text fallback in the same conversation:
`/nav [list|hide <id>|unhide <id>|rehide <id>|summarize <id>|manage [auto|hide|summarize] <ids...>]`,
plus `/nav hide-msg <N>` / `/nav unhide-msg <N>` for prompt/response messages (hide only).
Automatic cleanup reminders may also force a `manage_context` call for you when cleanup is allowed.

```jsonc
// 1) Discover candidates, 2) batch-clean, 3) restore if needed
list_context_items({view: "candidates"})
manage_context({tool_call_ids: ["<id>"], action: "hide", keep_lines: ["<line to keep>"]})  // keep_lines: hide only
manage_context({tool_call_ids: ["<id>", "<id>"], action: "auto"})
unhide_context({item_id: "<id>"})   // or: /nav unhide <id>
```

State is profile-isolated by default (`share_with_paseo` defaults to `false`);
sharing with a local Paseo host is opt-in only.


For ACP/Paseo sessions, Hermes does not use the top-level `toolsets` list. Add
the plugin toolset to the ACP platform explicitly:

```yaml
platform_toolsets:
  acp:
    - hermes-acp
    - session_navigation
```

Without that entry Hermes falls back to the built-in `hermes-acp` composite,
which does not contain `manage_context`, `hide_context`, `summarize_context`,
`list_context_items`, or `unhide_context`, so the model correctly reports that
cleanup tools are unavailable. Existing ACP sessions do not gain new tools
retroactively; start a new ACP session after changing the list.

The catalog distribution unit is `hermes-plugin/`, selected with
`subdir: hermes-plugin` at the pinned repository SHA. It contains only the
manifest, loader, MIT LICENSE, `THIRD_PARTY_NOTICES.md`, and vendor Python
packages. The adapter's runtime equivalent is `vendor/session_navigation_hermes/`;
the canonical adapter source stays in `adapters/hermes/` outside the distribution.

For an existing repository-root installation, stop Hermes/gateway, preserve the
shared SQLite database, remove the old plugin through Hermes's plugin manager,
and install the new subdirectory source. Updating the old root URL alone does
not switch its installation unit. Re-enable the plugin/settings and restart. The Python wheel can be
imported independently but does not automatically register a Hermes plugin.
`python_runtime: external` keeps this repository out of Hermes's shared
buildable workspace; use Hermes's managed Python runtime for host operation.

## Behavior and data

Hide is deterministic. Summarize calls the active session model through public
`ctx.llm.complete`; it may send the selected **whole original** to the configured
provider, subject to the 32,768-byte cap. There is no separate summarization
account or model fallback. Explicit Summarize upgrades a rule Hide, reuses an
accepted summary without another call, and retries factual validation once.
A failed upgrade returns an error and preserves the existing Hide replacement.
`manage_context(action="auto")` does not send every result to the model.
Results under 4 KiB are rule-hidden as `small_result`; larger results become
model-path candidates only when both prompt token usage and context window
are measured and utilization is at least 50%. With no or low usage they are
rule-hidden as `low_context_pressure`, and with no production sequence
summarizer, or when a custom per-item summarizer cannot accept the budget
contract, they are rule-hidden as `summary_unavailable`. Selected results
are batched largest-first within a capped source budget of at most 128 KiB;
overflow remains as `summary_budget`. The production sequence path also
applies a 32,768-token budget estimated including retry feedback and output
reservation. This is a local estimate that limits the experimental Auto
path, not a provider-enforced billing limit. Auto uses a 60-second deadline
and explicit Summarize 180 seconds; Auto rows cut off by the deadline are
rule-hidden as `summary_deadline`, while explicit Summarize fails with the
same error. The `manage_context` aggregate result keeps the existing
`ok`/`error` fields while also reporting a top-level `status`
(`success`/`partial_success`/`failed`), per-failure-row `retryable`/`cause`,
`hide_reason` on Auto rule-hide rows, and, when applicable, top-level
`summarized`, `hidden`, `hide_reasons`, `llm_calls`, `llm_tokens`, and
`elapsed_ms`. `verification_failed` is not retryable — it is not a signal to
retry the same ID unchanged. Even when the requested ID does not exist, a
prefix of 28+ characters that strictly matches exactly one ID in the current
transcript resolves to that canonical ID; shorter or ambiguous prefixes are
`not_found`. Hermes summary and cleanup-intent model calls record token
counts and cost in the SQLite `calls` ledger only when measured provider
usage is available. Cache read/write tokens and latency are not added to
the ledger schema and remain only in local structured logs, and
request/result bodies and raw provider IDs are never written to logs.

Rule Hide required evidence lines are included in excerpts verbatim, never
truncated even beyond 240 characters. If the UTF-8 byte sum of the evidence
lines exceeds 8,192 bytes the item is rejected as `evidence_dominates`.
Evidence uses this separate budget, while non-evidence excerpts/previews
keep the existing 3,072-byte budget. If the final replacement is at least
90% of the original's UTF-8 byte size it is rejected as `not_worthwhile` —
exactly 90% is also rejected. Only non-evidence long lines use the existing
head/tail bounded preview. `evidence_line_too_long` remains as a
backward-compatible code but is no longer newly raised for long evidence.

#### Structured error events

`manage_context.error` creates no new file or format; it reuses the existing
`manage-context event=<name> key=value` structured logger. With default
Hermes logging, INFO and above go to the profile-aware
`<HERMES_HOME>/logs/agent.log` (default home `~/.hermes/logs/agent.log`,
named profile `~/.hermes/profiles/<profile>/logs/agent.log`).
`gateway.error.log` is a stderr timestamp file and is not the reference path
for this event.

Each event line stays within a 512-character cap and carries only `at`
(UTC ISO-8601), `code`, `tool`, `mode`, `duration_ms`, `adapter`,
`hermes_version`, `plugin_version`, `session_hash`, and `stage`. `tool` is
`manage_context` (request validation/execution), `batch`
(`manage_context` per-row errors and single summarize execution), `hide`,
`unhide`, or `middleware` (`llm_request` middleware and its
registration/persistence bookkeeping). `mode` is
`hide|summarize|restore|auto` and `stage` is
`validate|gate|engine|timeout|unknown`. Middleware errors are recorded as
`mode=auto`, `stage=engine`, and at most one structured event is kept per
request even when failures chain within it; later failures go only to the
existing unstructured log. `session_hash` never stores the raw session id —
only the first 12 characters of the SHA-256 of its UTF-8 encoding.
`hermes_version` is `unknown` when the host does not publish a version.
Code normalization replaces `tool_call_id` with `target_id` and
`message`/`body` with `content` to strip identifier-like strings;
middleware exception classes are normalized to stable codes (e.g.
`DBError`→`db_error`, `EngineProtocolError`→`engine_protocol`). Message
bodies, tool args, prompts, session originals, tokens, raw session ids,
and raw tool-call ids are never recorded. Logging failures are swallowed
and never change tool return or exception flow.

Example (no sensitive data):

```text
manage-context event=manage_context.error at=2026-12-08T10:03:36.223Z code=target_ids_required tool=manage_context mode=auto duration_ms=2 adapter=hermes hermes_version=0.23.4 plugin_version=0.1.0 session_hash=6171b6f06b4b stage=validate
```

Originals, replacements and mutation state are stored in the local SQLite state
file; only outgoing request copies change. When a `[context-navigation]`
cleanup candidate boundary is eligible, the session model classifies the latest
genuine user instruction. Forced cleanup (and any deferred-bridge `tool_call`
hint) happens only for an explicit `cleanup_allowed` result. Explicit `defer`
or `restore` intent suppresses both the trailing `[context-navigation]` reminder
and forced tool selection, while `unclear` or malformed output, timeout, missing
trusted input, list/restore tool activity, and host-specified tool choices leave
only the advisory note without a forced choice. The stored history and the next
request are unchanged.
Unhide restores the original without rerunning the host tool.

#### Profile-isolated storage, Paseo opt-in, and `/nav` session scoping

Storage path and `host_profile` are resolved per call from the active Hermes
profile (`get_hermes_home()`), never frozen at `register()` time:

1. **Explicit path override (`SESSION_NAVIGATION_STATE_PATH`)**: when set to a
   non-empty path, always takes precedence.
2. **Paseo shared opt-in (`settings.share_with_paseo: true`, default `false`)**:
   opts the profile into sharing SQLite state with a local Paseo host at
   `$XDG_DATA_HOME/session-navigation/state.sqlite3` (or
   `~/.local/share/session-navigation/state.sqlite3`).
3. **Default profile isolation (`settings.share_with_paseo: false`)**: stores
   state strictly under `<active HERMES_HOME>/plugin-data/session-navigation/state.sqlite3`
   (e.g. `~/.hermes/plugin-data/session-navigation/state.sqlite3` for `default`,
   `~/.hermes/profiles/<name>/plugin-data/session-navigation/state.sqlite3` for
   named profiles). Profiles never share SQLite state unless opted in, and
   existing `~/.local/share/session-navigation/state.sqlite3` files or explicit
   settings are preserved untouched.

The `/nav` slash command accepts only the `session_id` provided by Hermes core
(ignoring `HERMES_SESSION_ID` and command arguments as session selectors) and
replies `Session navigation: no session.` when `session_id` is empty.
There is no cross-machine sync.
Treat stored originals/backups as sensitive data. Hide is not secure erasure.
The plugin does not add outbound telemetry, read credential files, execute shell commands,
or install software while handling a session.

### Cleanup cadence and active sessions

Cleanup is deliberately batched, not periodic. A boundary note is considered on
an outgoing request only after tool results are present, the latest boundary is
a tool result rather than a cleanup tool, and the eligible results account for
at least 32 KiB of new or unfired bytes. At most four notes are emitted per wave, and
repeated requests with the same step are suppressed. Rule-based hides therefore
appear in uneven batches: a long tool-heavy turn can hide many items at once,
while a short or cleanup-ended turn hides none. Hermes background review
forks are only proactively identified when the
latest user sentence generated by the host starts with one of three verified
prefixes and ends with the host's tool-policy trailer. Unknown host versions
or custom prompts are not authenticated this way, and a navigation-tool
refusal output confirmed in the request tail is the fallback compatibility
guard. Restricted requests skip transcript recording, target publication,
parent-session adapter writes, reminders, forced cleanup, and usage
tracking, but keep hidden-item projection and supervision rewriting. This
discrimination is a compatibility guard to reduce cost and state pollution,
not a security boundary.

Tool availability is fixed when an ACP session is created. Changing
`platform_toolsets.acp`, enabling the plugin, or installing an updated plugin
does not add tools to sessions that are already open. Start a new ACP session
after any of those changes. Fully restart Hermes and its gateway after updating
plugin files because imported Python modules are not replaced by a plugin
reload.

If a session reports `'manage_context' is not available in this session`, the
session started without the `session_navigation` toolset. Check that profile's
`platform_toolsets.acp`, then open a new ACP session. If tool calls are missing
despite an available toolset, verify that the running gateway loaded the
installed plugin version and inspect the boundary-reminder suppression reason
in debug logs.

### Pausing Hermes, runtime verification, and multi-profile toggles

- **DB-control-only Pause (Off)**: Pausing Hermes via Paseo Settings updates
  shared SQLite `adapter_control` and `adapter_sessions` atomically in a single
  transaction **without** disabling `settings.enabled` in `config.yaml`.
  Keeping `config.yaml` enabled ensures any legacy Hermes/gateway process
  (whose disabled middleware returns `None`) continues protecting existing
  hidden items, while updated adapters enter `protection_only` via
  `_is_effectively_enabled` + `_protection_only_rewrite` (keeping read/restore
  tools and `/nav` recovery commands active).
- **Strict invocation, position, & branch-alias identity fences**: Both
  `middleware_step` (On) and `_protection_only_rewrite` (Off) check exact
  5-tuple identity first (honoring explicit `visible` state unless ambiguous
  with a branch-alias hidden record) and allow clean `unknown`/`default` alias
  fallback only when the primary scope has no `(call_id, content_sha256)`
  record and no alias conflict exists. When no exact match applies and a hidden
  candidate shares `(call_id, content_sha256)` (e.g., shifted `result_position`,
  mismatched `invocation_digest`, missing invocation, or `unknown`/`default`
  conflict), a redaction placeholder (`[hidden:<item_id> withheld due to
  invocation or scope identity conflict]`) is emitted instead of a mismatched
  summary or raw original.
- **Unverified live-process & frozen-worker limits**: Durable `adapter_sessions`
  rows hold one entry per `scope_key` and cannot enumerate live, stale, or
  duplicate Hermes/gateway OS processes, nor prove frozen workers using
  `PluginContext.get_config` snapshots reloaded updated bundles or paused. Paseo
  always surfaces `protectionVerified: false` with unverified warnings and
  reinstall + full Hermes/gateway restart instructions (plus Outline / `/nav`
  unhide recovery).
- **D9 SQLite fail-open contract**: Because Hermes swallows `llm_request`
  middleware exceptions and provides no request-abort hook, SQLite read/write
  errors during a Hermes request fail open to the original request copy while
  logging an error and surfacing `db_error_pending` (see `adapter_control`
  lookup fail-closed guard for new mutations).
- **Multi-profile YAML writes, lock, journal & rollback**: Both Hermes On and
  Off hold Paseo's fail-closed cooperative lock
  (`~/.hermes/.session-navigation-toggle.lock`, created exclusively with
  `O_CREAT | O_EXCL` and released only by the owning inode/nonce/PID without
  time-based auto-removal; if a previous process crashed, verify no toggle is
  running and remove `~/.hermes/.session-navigation-toggle.lock` manually)
  across YAML writes, SQLite `setAdapterControl`, and journal cleanup. Enabling
  or reconciling across `~/.hermes/config.yaml` and
  `~/.hermes/profiles/*/config.yaml` persists a crash-recovery journal
  (`~/.hermes/.session-navigation-toggle.journal.json`), rejects symlinks,
  parses the full YAML document with the `yaml` Document/CST parser (preserving
  unrelated anchors/aliases, comments, flow maps, block scalars, and `...`
  document-end markers while failing closed in both inspection and toggling on
  duplicate keys, multi-document streams, merge keys, target-spine
  anchors/aliases, or invalid YAML, and verifying post-edit semantic equality for
  all unrelated keys), stages temp files across all targets, checks SHA-256 against concurrent modifications before commit, performs reverse rollback on disk or
  pre-commit SQLite errors, and preserves committed YAML+SQLite state while
  surfacing residual-journal status if post-commit journal cleanup fails. True
  OS-level cross-file atomicity against mid-rename crashes or non-cooperative
  external writers remains impossible.

Registered surfaces:

- Tools: `hide_context`, `summarize_context`, `list_context_items`,
  `unhide_context`, `manage_context`.
- Hooks: `post_api_request`, `subagent_start`.
- Middleware: `llm_request`, `tool_request`.
- Optional system-prompt supervision section and `/nav` command.
- Child scopes remain separate for session binding; Paseo's outline does not
  display subagent child rows or open child tabs.

## Admission and private dependencies

Run the actual host admission check against the subdirectory in a clean
checkout of the release commit:

```sh
hermes plugins validate --install-deps /path/to/session-navigation/hermes-plugin
```

Validation of the committed subdirectory passes with `security scan — safe`.
The unchanged Python policy produces three medium `sudo_usage` notes in
`vendor/session_navigation/policy.py` (comment and quoted command-parser
literals) and one medium `unicode_escape_chain` note in
`vendor/session_navigation_hermes/usage.py` (CJK Unicode-range regex); medium
notes are verdict-neutral.
The repository-wide fixture corpus and TypeScript artifacts are not part of
this Python runtime distribution. No scanner rules or detection strings changed.

The manifest matches actual registrations, and `hermes-plugin/` imports zero
private Hermes core modules or private core attributes at runtime:

- **Middleware coexistence unobserved/unguaranteed:** Hermes exposes no
  documented public API to enumerate other `llm_request` middlewares. The
  adapter performs no private manager lookup, records `other_middlewares` as
  `None` (`other_middlewares=unknown` in debug logs, never fabricated as `0`),
  and applies request-copy rewrites when enabled. Neither safe coexistence nor
  exclusive rewrite ownership with other `llm_request` middlewares is guaranteed.
- **Display-only local token approximation:** `usage.py` uses a local,
  dependency-free Unicode-aware heuristic adapted from Hermes's MIT-licensed
  `estimate_tokens_rough` (attributed in `THIRD_PARTY_NOTICES.md`) solely for
  approximate `next ≈` deltas in the `/nav` footer. It is not used for
  byte-based reminder triggers or exact restoration, and its values are rough
  approximations that may differ from actual model tokenization or drift from
  future Hermes host releases.

Evaluation harnesses and developer probes also import private APIs but are
outside the installed subdirectory and are not loaded or scanned as runtime
plugin files. See the [review disclosure](release/hermes-pr-body.md) for
limitations and scan details. A passing validator (`ok: true`, `security scan —
safe`) does not by itself guarantee middleware coexistence.

Canonical engine/adapter sources remain in `src/session_navigation/` and
`adapters/hermes/`. Synchronize with `uv run python tools/sync_hermes_vendor.py`;
verify without writing with `uv run python tools/sync_hermes_vendor.py --check`.
Do not edit vendor copies independently.

For human-facing supervision examples, see
[the Hermes supervision guide](hermes-human-supervision.md).
