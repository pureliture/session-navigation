# Changelog

## Unreleased — manage-context rename (OMP/Hermes)

- Session navigation 패널이 완료된 이력을 재검증하는 동안 `Older activity
  completeness is uncertain — showing loaded history.` 경고와 `loaded entries`
  표시가 1프레임 번쩍이던 문제를 고쳤다. 재검증 중에는 마지막 완료 상태를
  유지하고, 재조회가 실제로 불완전/오류로 확정될 때만 경고를 표시한다.

- Hermes background review fork는 검증된 호스트 prefix와 tool-policy trailer가
  모두 있는 생성 문장에서 proactive하게 격리하고, 알 수 없는/custom prompt에서는
  확인된 navigation 도구 거부 출력만 fallback으로 사용한다. 제한된 요청은
  transcript recording, target publication, parent-session adapter write, cleanup
  reminder, forced tool choice, usage tracking을 생략하지만 hidden-item projection은
  유지한다. bridge argument-validation error와 plugin disabled 결과는 거부로
  취급하지 않는다.
- 측정된 provider usage가 있는 Hermes summary와 cleanup-intent `ctx.llm` 호출만
  SQLite `calls` ledger에 기록하고, cache read/write token과 latency는 로컬
  structured log로 제한한다. bounded `manage`, `reminder`, `restricted`, debug
  `prefix` event는 tool output body나 raw tool-call/provider ID를 포함하지 않는다.
- `manage_context(action="auto")`는 4 KiB 미만 결과를 모델에 보내지 않고,
  측정된 prompt utilization이 50% 이상일 때만 큰 결과를 모델 경로로 선택한다.
  선택은 128 KiB capped source budget과 estimate 기반 32,768 token budget을
  따르며 auto/summarize deadline을 적용한다. 행별 `hide_reason`과 상위
  `summarized`, `hidden`, `hide_reasons`, `llm_calls`, `llm_tokens`, `elapsed_ms`를
  보고한다. cleanup reminder는 measured prompt utilization이 25% 미만이면 credit을
  소비하지 않고 미룬다.
- `manage_context` aggregate 결과는 상위 `status`(`success`/`partial_success`/
  `failed`), 실패 행의 allowlist 기반 `retryable`/`cause`를 추가하고, 현재
  transcript 안에서 28자 이상의 unique strict prefix만 canonical ID로 해석한다.
- Paseo Outline jump의 약속 범위를 실제 동작에 맞게 축소했다. 근처/로드된 범위
  jump와 Preview는 유지하지만, older-history pagination이 필요한 deep jump는
  **Deep jump time limit** 설정(5/10/20/30초, 기본 10초)에 도달하면
  `deep_jump_time_limit`으로 중단한다. 진행 중에는 깊은 항목이 수십 초 걸릴
  수 있음을 한국어 보조 안내로 표시하고, 실패 시 pagination 정지/시간 제한과
  로드된 범위 미검출을 구분해 안내한다.
- README와 Paseo OVERVIEW에 jump 계약을 명시했다. collapsed host turn-summary
  안에 숨은 row는 도달할 수 없고, 긴 세션의 deep jump는 구조적으로 느리며,
  jump는 undocumented host internals에 의존해 Paseo 업데이트로 깨질 수 있다.
  장기 수정 방향은 `docs/proposals/paseo-chat-navigation-api.md` 초안에 있다.
- Paseo Outline의 chat jump 매칭을 위치 기반 삼각측량으로 재설계했다. 가상화된
  창 안에서 identity/강한 text로 식별된 anchor row들의 DOM 순서를 세어 target
  row의 예상 위치를 계산하며, 모호성을 배제하는 보수적 수용 규칙(bracketed run의
  정확한 cardinality, timeline edge에서만 신뢰하는 edge run, 다른 row 소유
  위치 거부)을 모두 통과할 때만 text needle보다 우선 적용한다. 호스트가
  mount 상태로 synthesized id를 부여해 identity 매칭이 원천적으로 불가능한
  첫 user 메시지(`:initial-message`)도 older timeline edge에서 찾을 수 있다.
- fallback timeline의 message id 해석을 호스트 stream id 우선순위와 동일하게
  `clientMessageId` → `messageId` 순으로 정렬했다. 두 id를 모두 가진 row에서
  outline row identity와 chat DOM의 `data-history-row-id`/`data-message-id`가
  어긋나 identity 매칭이 성립하지 않던 문제를 수정한다.
- jump 탐색 실패 시 구조적 진단 항목을 client perf ring에 기록한다. target
  kind/order, row candidate 수, identity attribute 보유 수, role marker의
  row 내외 분포, mounted order 범위, best gap, cutoff 사유만 담고 message
  text/needle/id 값은 절대 포함하지 않는다.
- older-history pagination을 시작한 뒤에는 spinner가 보이지 않는 relay 대기
  구간에서도 jump를 pagination-pending 상태로 취급한다. 진행이 없는 일반
  탐색은 기존 2.5초(complete-history는 4초) cutoff를 유지하지만, scrollable
  chat에서 `loadOlder`가 실제로 발행된 뒤에는 15초 pagination cutoff를
  적용해 첫 older page가 몇 초 늦게 도착해도 jump가 살아남는다. 진짜로
  멈춘 pagination은 15초 cutoff 또는 30초 hard ceiling에서 실패하며,
  streaming tail churn은 여전히 진행으로 세지 않는다.
- jump 실패 진단을 perf-diag 모드와 무관하게 strict RPC로 plugin server에
  전달한다. 서버는 최근 64건의 in-memory ring과 최근 128건/64 KiB의 durable
  `seek-diagnostics.jsonl` backing file에 보관하고, Settings의 Diagnostics
  섹션에서 최근 5건을 읽을 수 있다. strict schema는 message text, needle,
  row id, scope key를 원천 차단한다.
- jump UX를 개선했다. 탐색 중 notice 영역에 "Jumping…" 진행 표시를 보여주고,
  실패 시 target까지의 order gap이 한 번이라도 줄었다면 사용자를 target에 더
  가까운 위치에 남기고 초기 스크롤 복원을 생략한다(측정 가능한 진행이 전혀
  없을 때만 복원). 새 jump이 진행 표시를 덮어쓰는 race도 막는다.
- Paseo Outline의 오래된 row로 jump하는 동안 streaming tail의 DOM 변화를 진행으로
  오인하지 않도록 `scrollToMessageInChat`을 수정했다. target order를 아는 경우
  진행은 target까지의 order gap 감소와 관찰된 older-history pagination으로만
  판단하고 hard timeout을 30초로 낮췄으며, trusted user
  wheel/touch/pointer/key scrolling은 즉시 탐색을 취소하고 plugin의 untrusted
  synthetic scroll event는 무시한다.
- OMP npm package renamed `@pureliterature/session-navigation-omp` →
  `@pureliterature/manage-context-omp`; OMP overlay command renamed
  `/session-navigation` → `/manage-context`.
- Hermes plugin renamed `session-navigation` → `manage-context`
  (`plugin.yaml`, catalog draft, install commands). Paseo keeps managing
  both the new `manage-context` and legacy `session-navigation` Hermes
  config entries and install paths during migration.
- Unchanged for compatibility: SQLite state path
  (`~/.local/share/session-navigation/state.sqlite3`), Hermes
  `session_navigation` toolset key, toggle lock/journal filenames, Python
  import packages, and the Paseo `Session navigation` name/scope.
- Migration: uninstall/remove the old OMP extension and Hermes plugin dir,
  install the new packages, and restart the hosts.

## 0.1.0 — release preparation

Publication and registry/catalog approval are separate steps; see
[the release checklist](docs/release/checklist.md).

### Distribution and migration

- Prepare public npm packages `@pureliterature/session-navigation-omp` and
  `@pureliterature/session-navigation-paseo`, both version 0.1.0.
- Prepare Paseo reviewed-registry slug `pureliture/session-navigation` and
  the Hermes `session-navigation` catalog entry, pinned to a reviewed full SHA
  with `subdir: hermes-plugin`.
- For ACP/Paseo sessions, add `session_navigation` to
  `platform_toolsets.acp`. Hermes ignores the top-level `toolsets` list for
  ACP and otherwise exposes only the built-in `hermes-acp` composite, which
  has no context-cleanup tools.
- Retire the standalone Python CLI and OMP Python daemon. OMP and Paseo use
  the bundled TypeScript core and need no Python installation. Hermes keeps
  the Python engine and synchronized vendor mirror.
- Stop sessions, back up/preserve the SQLite state, remove the old manually
  copied OMP extension in each profile, install the new host packages, and
  fully restart hosts/gateways. Use `uv tool uninstall session-navigation`
  only to remove an existing legacy uv tool installation.
- Import preserved legacy `pi:` state into new `omp:` scopes once, without
  deleting or modifying the original legacy rows.
- Distribute Hermes from `hermes-plugin/`, containing only its loader, manifest,
  MIT LICENSE and unchanged vendored Python runtime. Preserve all detection
  strings; repository fixtures and TypeScript packages remain outside that unit.
  Canonical engine/adapter sources stay in `src/session_navigation/` and
  `adapters/hermes/`; `tools/sync_hermes_vendor.py` synchronizes both mirrors and
  `--check` supplies the parity gate. Direct Git installs must select the subdir.
- Include the plugin root's adjacent vendor tree in Python wheels so fresh
  wheel imports work. A wheel alone does not register a Hermes plugin.

### Summaries and safety

- Hermes asks the session model to classify cleanup intent before forcing
  `manage_context`. Explicit `defer` or `restore` intent suppresses both the
  trailing cleanup reminder and forced tool choice, while unclear, failed,
  timed-out, or malformed classification leaves only the advisory note and
  preserves host-specified tool choices.
- Verify `search_files` matches projections in the rendered Hide replacement:
  shown rows must be verbatim projection lines in source order and every
  required evidence line must survive. Previously the matches path was
  computed but always rejected by the files-only render verifier; the strict
  check restores safe, restorable hiding without relaxing caps or refusing
  fewer protected errors.
- Send the whole original tool result to Summarize, including facts beyond
  character 12,000. Enforce a **32,768-byte UTF-8 source cap** and return
  `input_too_large` rather than silently truncating the source.
- Explicit Summarize upgrades an existing rule Hide replacement to an
  accepted LLM summary. Reusing an accepted LLM summary is idempotent and
  makes no new model call.
- Retry factual-validation failures exactly once with English feedback
  identifying missing/altered facts or numbers. Count both calls in usage.
  Final failure returns an error and preserves an existing Hide replacement.
- Preserve CAS/version fences across retries, concurrent mutations and
  session changes. Unhide restores the original without a work-tool rerun.
- Return `keep_lines_too_broad` for a selection that cannot provide the
  required reduction; do not silently claim successful compaction.
- Validate comma-grouped numbers alongside other literal facts.
- Keep original host history and stored originals unchanged; apply all
  exclusions/replacements only to outgoing request copies.
- Harden Hermes Off toggling and multi-profile `config.yaml` updates in Paseo:
  - Record live `protection_only` and import-time `RUNTIME_BUNDLE_FINGERPRINT`
    markers in `adapter_sessions.capabilities`, fail closed in
    `_is_effectively_enabled` on `adapter_control` lookup errors, break the
    `.schemas`/`.handlers` import cycle, and enforce strict 5-tuple invocation,
    shifted-position `(call_id, content_sha256)`, exact-`visible` precedence,
    and `unknown`/`default` branch-alias fences in both `middleware_step` and
    `_protection_only_rewrite`.
  - Switch Hermes Off in Paseo Settings to DB-control-only (`adapter_control` +
    `adapter_sessions` updated in a single SQLite transaction while leaving
    `config.yaml` enabled so legacy/frozen Hermes processes never disable
    middleware protection), always report `protectionVerified: false` given
    durable `adapter_sessions` cannot enumerate live OS processes, and surface
    accurate reinstall/full-restart, `PluginContext.get_config`, and D9 SQLite
    fail-open guidance.
  - Linearize both Hermes On and Off toggles under a single fail-closed
    cooperative lock (`O_CREAT | O_EXCL`, verified on release by inode/nonce/PID
    without time-based stale reclamation, with explicit manual crash-recovery
    guidance) held through SQLite `setAdapterControl` and journal cleanup; protect
    multi-profile YAML writes with persisted crash-recovery journaling,
    symlink rejection, full-document `yaml` AST parsing/validation (preserving
    unrelated anchors/aliases, comments, flow maps, multiline scalars, and `...`
    end markers while propagating parse/validation errors to inspection and
    failing closed on duplicate keys, multi-doc streams, merge keys, or
    target-spine anchors/aliases, plus verifying semantic invariance of all
    unrelated keys), SHA-256 conflict
    SQLite failure, and non-rollback residual-journal reporting if post-commit
    journal cleanup fails (documenting OS limits against non-cooperative
    writers and mid-rename crashes).
- Tighten `protected_error` and `sensitive_invocation` matchers to same-line
  domain+state co-occurrence and credential-bearing keys/tokens so ordinary
  code, Korean prose, and CLI flags remain eligible, replace per-turn/50-75-90%
  reminder nagging with a post-tool phase-aligned >=32 KiB accumulation trigger
  (re-arming on cleanup or +100 KiB intra-turn growth, silent on user/chat turns,
  decoupled from context-occupancy %, listing all candidate IDs directly, and
  suppressing Unhide growth), pin OMP context tools as top-level `essential`
  tools, broaden OMP/Paseo read-only query tool collection (`grep`, `glob`,
  `web_search`, agent/model inspection), and instruct consolidated `manage_context`
  batch cleanup with bounded head/keep/tail fallback on dense pipe/path outputs.
- Summarize `manage_context` batches chronologically using a hybrid sequence
  pipeline: bounded high-signal excerpts remove `input_too_large` refusals on
  >32 KiB items, rolling `sequence_summary` carry-over links multi-chunk runs,
  earlier slots store self-contained 1-line step traces, and the final slot
  appends the consolidated `[Sequence summary]` without coupling per-item Unhide.

### Scopes and compatibility

- Discover registered subagent scopes and render child-scoped controls in
  Paseo. Unsupported or unregistered children show **subagent context is not
  managed**, rather than applying parent-scope mutations to a child.
- Track active workspace sessions in Paseo Explorer across mobile/native and
  compact web layouts using guarded Paseo 0.15.3 focus/layout state, with a
  bound-session chooser fallback, native row-tap Preview, and own-scope routing
  for Paseo-spawned OMP subagents (#13).
- Bind Hermes custom-profile Paseo providers (`agents.providers`, `hermes-<profile>`,
  and `/.hermes/profiles/<profile>` cwds) to their registered `hermes:<profile>:...`
  SQLite scopes while preserving chronological `User`/`Assistant` timeline rows,
  strip leading blank lines and ACP Reasoning fences from outline message previews,
  and replace the generic file-sheet Summarize icon with a compression-arrows +
  4-point-star icon.
- Preserve Hermes `options_omitted` targets in Paseo (`service.ts`), display
  post-compaction `compacted_bytes_size` across hidden/summarized rows, groups,
  and saved-byte totals, fix Paseo old-to-new virtualized chat navigation and
  highlight timer races, auto-scroll the Outline to the latest entries when
  switching sessions, and accept empty `keep_lines: []` on strict-schema
  `manage_context` calls.
- Replace the hardcoded Paseo version whitelist (`0.15.3`/`0.15.4`) with a
  `>=0.15.3` semver floor backed by runtime structural guards, render
  `Loading outline…` without false `No session in view` or `Adapter not detected`
  banners while initial session/scope resolution settles, unify outline message
  labels to `User` / `Agent`, display single-unit `post/pre` sizes (`31.4/98.6 KiB`,
  `0.5/20.0 KiB`) on hidden/summarized rows and groups, format `manage_context`
  outputs with per-item `[hide]`/`[summarize]` mode, tool name, and `post/pre`
  sizes, make `manage_context` call history visible and searchable in Paseo's
  Outline, and harden desktop + mobile React Native scroll behavior (non-session
  tab remount reset, live `stick-to-bottom`, search scroll restore, bottom group
  expand / `PreviewDrawer` reveal, `cancelChatNavigation`, and Paseo chat
  `followOutput` release on older-row jumps).
- Raise `MAX_EVIDENCE_EXCERPTS` (`max_evidence_excerpts`) from `8` to `20` across
  the Python and TypeScript engines, allow explicit `summarize_context` (`allow_fallback=false`)
  to proceed even when rule-based baseline exceeds excerpt caps, and extend the
  explicit head/tail hide fallback to `hide_context` (`/nav hide`) in both Hermes
  and OMP so multi-file `git status` / `git diff --stat` outputs never fail with
  `verification_failed` or remain stranded in candidate reminders.
- Unify Paseo's Hermes timeline loading with OMP on the server (`server/hermesHistory.ts`)
  by reading `~/.hermes/.../state.db` in read-only mode (`DatabaseSync` `readOnly: true`),
  preserving full pre/post-interruption chronological history, Codex `codex_message_items`,
  `msg:*` prompt/response hide/unhide parity, manageable `terminal`/`read_file`/`search_files`
  records with `options_omitted`, and `_usage_anchor` context token totals (keeping ACP
  timeline merge only as a fallback when no local `state.db` is present).
- Show the full Paseo Outline history from the list RPC and full cached Hermes/fallback timelines instead of a 150-row tail plus older-page merge. Restore `hide`/`summarize` capabilities for unregistered Hermes sessions when a verified, enabled host adapter is installed on disk, while keeping registered sessions and adapter-off states on the existing gates.
- Close remaining OMP/Hermes/Paseo parity gaps (#1–#6): expand Hermes and OMP
  manageable tool allowlists (including `web_search`, `web_extract`, `execute_code`,
  `eval`, `vision_analyze`, `skill_view`, `tool_describe`, browser/Paseo inspection
  tools, read-only `mcp_*`/`brain_*` tools, and flexible `omitted` options on
  `search_files`), compose Hermes `llm_request` compaction cleanly alongside other
  middlewares instead of bypassing hidden items, support multi-block (`text + image`
  / multiple `text`) `toolResult` compaction in OMP, give queued `Summarize` jobs
  per-item deadlines with clear `"Summary queued — runs on next prompt"` UI status,
  raise discovery caps to `32 MiB / 5,000` newest-first with `records_capped`
  notices, and match `message_text` / `<paseo-system>` / extended tool hints in
  `chatNavigation.ts`.
- Keep child tools, guidance and reminders suppressed by default. OMP's
  standalone subagent activation remains gated; passive child support does
  not imply universal host/delegation support.
- Verify OMP 18.18.3 with Bun 1.4.4; require Bun >=1.4.4.
- Verify Paseo 0.15.3; require Paseo >=0.15.3 and Node >=22.13 for its worker.
  The Node 22.13 worker build/tests were verified, not full daemon/UI acceptance
  at that floor.
- Require Hermes >=0.20.1 based on hook/API availability; live verification
  used newer Hermes source. Keep guarded private middleware-count/token-estimate
  helpers pending public equivalents and maintainer review.
- Preserve the Paseo runtime ID `paseo-plugin` for installed state. The registry
  slug and npm package name do not rename that runtime identity.
- Upstream pi, other Paseo versions, and the complete live race/crash/nested
  delegation matrix are not claimed as verified.
