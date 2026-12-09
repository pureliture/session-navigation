# Hermes plugin installation and compatibility

The plugin is version **0.1.0** and requires **Hermes >=0.20.1**.
That is the historical API floor, not live acceptance on every intervening
release. Recorded live checks used Hermes source
`cdf7ea4d0893e3cdd4ea9b2c12a554bda1164dd8`.

## Install

After official catalog approval:

```sh
hermes plugins install manage-context
hermes plugins enable manage-context
hermes config set plugins.entries.manage-context.settings.enabled true
```

Until catalog approval, install the public repository at a reviewed commit:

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
`manage_context(action="auto")`는 모든 결과를 모델에 보내지 않는다. 4 KiB 미만
결과는 `small_result`로 규칙 숨김하고, 그보다 큰 결과도 prompt token 사용량과
context window가 모두 측정되어 utilization이 50% 이상일 때만 모델 경로의 후보가
된다. 사용량이 없거나 낮으면 `low_context_pressure`, production sequence
summarizer가 없거나 custom per-item summarizer가 budget 계약을 받을 수 없으면
`summary_unavailable`로 규칙 숨김한다. 선택된 결과는 큰 것부터 최대 128 KiB의
capped source budget 안에서 배치하고 overflow는 `summary_budget`으로 남긴다.
production sequence 경로는 retry feedback와 출력 예약을 포함하는 estimate 기반
32,768 token budget도 적용한다. 이것은 provider가 강제하는 billing 한도가 아니라
실험적 Auto 경로를 제한하는 로컬 추정치다. Auto는 60초, explicit Summarize는
180초 deadline을 사용하며, Auto에서 deadline에 잘린 행은 `summary_deadline` 규칙
숨김, explicit Summarize는 같은 error로 실패한다. `manage_context` aggregate
결과는 기존 `ok`/`error`를 유지하면서 상위 `status`(`success`/`partial_success`/
`failed`), 실패 행의 `retryable`/`cause`, Auto 규칙 숨김 행의 `hide_reason`, 그리고
적용 가능한 경우 상위 `summarized`, `hidden`, `hide_reasons`, `llm_calls`,
`llm_tokens`, `elapsed_ms`를 보고한다. `verification_failed`는 같은 ID를 그대로
재시도하라는 신호가 아니므로 retryable이 아니다. 요청한 ID가 없더라도 28자 이상의
prefix가 현재 transcript의 정확히 하나의 ID에만 strict prefix로 맞으면 그 canonical
ID로 해석하고, 짧거나 모호한 prefix는 `not_found`다. Hermes summary와 cleanup-intent
모델 호출은 측정된 provider usage가 있을 때만 SQLite `calls` ledger에 token 수와
cost를 기록한다. cache read/write token과 latency는 ledger schema에 추가하지 않고
로컬 structured log에만 남기며, 요청/결과 본문이나 raw provider ID는 로그에 쓰지
않는다.

규칙 Hide의 required evidence line은 240자를 넘어도 자르지 않고 원문 그대로
excerpt에 포함한다. evidence line들의 UTF-8 바이트 합이 8,192바이트를 초과하면
`evidence_dominates`로 거부한다. evidence는 이 별도 budget을 사용하고, 비-evidence
excerpt/preview는 기존 3,072바이트 budget을 유지한다. 최종 replacement의 UTF-8
바이트가 원문의 90% 이상이면 `not_worthwhile`로 거부하며, 정확히 90%도 거부다.
비-evidence 장문 line만 기존 head/tail bounded preview를 사용한다.
`evidence_line_too_long`은 하위 호환 코드로 남지만 긴 evidence를 이유로 새로
발생하지는 않는다.

#### Structured error events

`manage_context.error`는 새 파일이나 새 포맷을 만들지 않고 기존
`manage-context event=<name> key=value` structured logger를 그대로 사용한다.
Hermes 기본 로깅에서는 INFO 이상이 profile-aware `<HERMES_HOME>/logs/agent.log`
에 기록된다. 기본 홈은 `~/.hermes/logs/agent.log`, named profile은
`~/.hermes/profiles/<profile>/logs/agent.log`다. `gateway.error.log`는 stderr
타임스탬프 파일이므로 이 이벤트의 기준 경로가 아니다.

이벤트 한 줄은 512자 상한 안에서 `at`(UTC ISO-8601), `code`, `tool`, `mode`,
`duration_ms`, `adapter`, `hermes_version`, `plugin_version`, `session_hash`,
`stage`만 가진다. `tool`은 `manage_context`(요청 검증/실행), `batch`
(`manage_context` 행 오류와 단일 summarize 실행), `hide`, `unhide`, `middleware`
(`llm_request` middleware와 그 registration/persistence bookkeeping)다. `mode`는
`hide|summarize|restore|auto`, `stage`는 `validate|gate|engine|timeout|unknown`다.
middleware 오류는 `mode=auto`, `stage=engine`으로 기록하고, 같은 요청에서 연쇄된
실패가 있어도 구조화 이벤트는 최대 1개만 남긴다. 이후 실패는 기존 비구조화
로그에만 남긴다. `session_hash`는 원본 session id를 저장하지 않고 UTF-8로
인코딩한 값의 SHA-256 앞 12자만 사용한다. `hermes_version`은 호스트가 공개한
버전을 얻지 못하면 `unknown`이다. 코드 정규화는 식별자형 문자열을 제거하기 위해
`tool_call_id`를 `target_id`, `message`/`body`를 `content`로 치환한다. middleware
예외 클래스는 안정적인 코드로 정규화한다(예: `DBError`→`db_error`,
`EngineProtocolError`→`engine_protocol`). 메시지 본문, tool args, prompt,
세션 원문, token, 원본 session id, 원본 tool-call id는 기록하지 않는다.
로깅 실패는 삼켜서 도구 반환/예외 흐름을 바꾸지 않는다.

예시(민감정보 없음):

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
at least 32 KiB of new or unfired bytes. When prompt-token usage and the context
window are both known, notes also defer below 25% window utilization without
consuming the reminder credit. At most four notes are emitted per wave, and
repeated requests with the same step are suppressed. Rule-based hides therefore
appear in uneven batches: a long tool-heavy turn can hide many items at once,
while a short or cleanup-ended turn hides none. Hermes background review fork는
호스트가 생성한 최신 user 문장이 검증된 세 가지 prefix 중 하나로 시작하고
호스트의 tool-policy trailer로 끝날 때만 proactive하게 식별한다. 알 수 없는
호스트 버전이나 custom prompt는 이 방법으로 인증하지 않으며, 요청 tail에서 확인된
navigation 도구 거부 출력이 fallback compatibility guard다. 제한된 요청은 transcript
recording, target publication, parent-session adapter write, reminder, forced
cleanup, usage tracking을 생략하지만 hidden-item projection과 supervision
rewriting은 유지한다. 이 판별은 보안 경계가 아니라 비용·상태 오염을 줄이는
호환성 guard다.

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
safe`) neither guarantees catalog admission nor guarantees middleware
coexistence.

Canonical engine/adapter sources remain in `src/session_navigation/` and
`adapters/hermes/`. Synchronize with `uv run python tools/sync_hermes_vendor.py`;
verify without writing with `uv run python tools/sync_hermes_vendor.py --check`.
Do not edit vendor copies independently.

For human-facing supervision examples, see
[the Hermes supervision guide](hermes-human-supervision.md).
