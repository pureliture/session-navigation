Session navigation adds a reversible context outline to Paseo's right-hand Explorer.
Browse user messages, assistant messages and tool results; hide or summarize supported
items, then restore them when needed. Original host history is not deleted: the host
adapter changes only the outgoing request copy. Hide is not a secret-erasure feature.

## Setup

The Paseo daemon must run Node **22.13 or later** (`node:sqlite`). Python and a separate
CLI are not required. The shared TypeScript engine and Node driver are embedded in a
worker-source artifact shipped with this plugin. Unsupported runtimes show an explicit
upgrade message rather than attempting to launch Python. The manifest's Node engine
metadata is informational on Paseo 0.15.3; the server enforces the runtime check.

The manifest requires Paseo 0.15.3 or later; versions `>=0.15.3` (including `0.16.x`
and newer) remain enabled automatically as long as runtime structural guards match.
Set top-level `pluginsEnabled: true` in the daemon configuration and restart it.
The OMP adapter requires Bun 1.4.4 or later; the Hermes adapter requires Hermes 0.20.1 or later.
For OMP request rewriting, install the matching OMP extension as described in the README.
Other providers can supply display-only timeline rows. Hide and Summarize are enabled
only for a registered, compatible, enabled session adapter advertising that capability.
Existing hidden items can always be restored without an adapter. The panel distinguishes
missing adapters (with an installation hint), incompatible protocols, disabled adapters,
database failures and engine/runtime errors. Summarize queues work for the session
adapter's own model; Paseo never substitutes a separate model.

## Explorer and preview

Use Explorer's **+ → Session navigation**. On web, the workspace panel follows the
visible session through tab/layout state and chat/timeline identity matching; empty or
non-session screens show **No session in view**. On mobile and native clients, it
follows Paseo `>=0.15.3` client focus updates within the current workspace and falls back
to a bound-session chooser when no session is focused or on pre-0.15.3 hosts.
Tapping a row on native clients opens its read-only **Preview** instead of scrolling
chat DOM. An optional picker pins an agent; **Follow visible session** clears the pin.
Paseo remembers open tabs and the follow/pin choice. Closing the tab stays closed;
there is no forced first-time opening. Command Center's **Open session navigation**
and **/nav** also open the agent panel.

Hide and Unhide retain rows in the outline. The read-only **Preview** drawer shows
original input/output or message text. Hidden tools show the stored **Sent to model**
replacement beside the originals, including pending-summary state; hidden messages
show **Removed from context**. Text previews are bounded to 8 KiB per payload with a
truncation marker. IDs and metadata remain selectable.

## Jump-to-chat contract

Jump-to-chat은 best-effort다. Paseo 0.15.3에는 timeline item을 reveal하는 공개
plugin API가 없다. desktop host가 Chat Outline Rail을 렌더링하면 플러그인은 먼저
그 host UI를 사용한다. target daemon-timeline sequence에서 양방향으로 가장 가까운
prompt tick을 고르되 exact tie에서는 앞쪽 tick을 고르고 클릭한 뒤, host의
centered-window fetch와 reveal을 이용한다. 정확한 target tick이 없어도 가장 가까운
tick 클릭은 유지한다. 이 클릭이 가져오는 prefetch 이득을 버리지 않기 위해서다.

host의 active-tick 상태는 loading/reading-position signal일 뿐이다. exact
user-prompt target이어도 성공에는 target row 또는 명확히 식별된 group이 있고
플러그인의 row navigation이 성공했다는 evidence가 필요하다. target evidence는
bounded rail wait마다 다시 확인하므로 active-tick signal이 없거나 늦어도 row가
mount되면 전체 rail timeout을 기다리지 않고 완료할 수 있다. 클릭 전에 이미 active였던
tick은 target 도착의 증거가 아니다.

rail 대기의 hard cap은 4초다. 그 안에서도 클릭 후 관찰 가능한 진행이 800ms 동안
없으면 target mount를 성공으로 추정하지 않고 즉시 기존 fallback seek로 전환한다.
진행은 실제 DOM/상태 변화만 인정한다. 로드된 row 수나 identity 값 집합의 증가,
scroll position 변화, target을 포함할 수 있는 row/group/message 구조 노드 추가,
exact prompt tick의 새 active transition이 해당한다. 진행이 계속 관찰되면 hard cap까지
기다려 느린 host fetch와 prefetch 이득을 보존하지만, hard cap은 연장하지 않는다.
조기 전환은 성공이 아니라 fallback 시작이다. rail이나 daemon-timeline sequence가 없거나
유효한 arrival signal이 클릭 후 나타나지 않으면 undocumented renderer internals로
fallback한다. virtualized DOM scanning과 synthetic scroll/wheel events로 older-history
pagination을 유도하는 이 경로와 rail 경로는 Paseo update로 깨질 수 있다.

- Outline browsing, read-only Preview, and jumps to rows with a usable ID/identity
  that are already mounted or reachable in the currently loaded/scrollable chat range
  are the supported surface. Near jumps are normally fast, though still host-dependent.
  When the Chat Outline Rail is available, deep prompt rows and rows after a nearby
  prompt can use the host's centered-window jump instead of walking older pages.
- Fallback jumps needing older-history pagination are structurally slow in long
  sessions: pages arrive one relay at a time and deep targets can take tens of seconds
  or never arrive. The **Deep jump time limit** setting offers 5, 10, 20, or 30 seconds
  (default: 10 seconds).
- Rows without a usable ID/identity — for example a first user message rendered under
  a synthesized host id — cannot be jumped to even when already mounted. Rows hidden
  inside Paseo collapsed turn-summaries are likewise unreachable when the host does
  not expose a separate row identity for them; DOM position is not a reliable substitute.
- Failure notices distinguish a stopped older-history load or deep-jump time limit
  from a target not found in the loaded range. Preview is the dependable fallback.

The long-term fix requires host support; see the draft upstream API proposal at
`docs/proposals/paseo-chat-navigation-api.md`.

## Jump 진단 읽기

Outline row jump이 rail fast path를 시도하면 플러그인은 perf-diag 모드와 무관하게
성공·fallback·취소를 `chatJump.outlineRail` 진단 한 건으로 서버에 보고한다.
여기에는 target/tick seq, tick 수와 발견 여부, exact tick 여부와 클릭 전 active
여부, click·mount·timeout 시각(rail 시작 기준 ms), idle fallback 임계값과 발생
여부·시각, 관찰된 진행 횟수, 도착 대기 방식(`arrival_mode`:
`active-tick` 또는 `row-mount`)과 도착/timeout 시각, settle/`navigateLoaded`
소요, rail 단계 `result`, 전체 jump `final_result`,
`rail_phase_ms`·`fallback_ms`·`total_ms`만 포함된다.
`total_ms`는 rail 시작부터 전체 jump 종료까지이고, `fallback_ms`는 rail 단계
이후 fallback seek에 소요된 시간이다. 최상위 `ok`는 전체 jump 성공 여부다.
seek fallback이 실패 cutoff까지 가면 기존처럼 `chatJump.seek` 실패 진단도 한
건 보고한다. seek 진단에는 target kind/order, mounted order 범위, row/role
marker 수, best gap, older-history 요청 수, pagination/spinner 상태, cutoff 사유
같은 count·position·boolean만 포함된다. message text, needle, row id, scope key는
스키마상 아예 실을 수 없다.

확인 방법:

1. Paseo에서 **Open session navigation settings**(Command Center)를 열거나
   Session navigation 패널의 설정 버튼을 연다.
2. **Diagnostics** 섹션에서 최근 jump 진단 최대 5건을 JSON으로 확인한다.
3. daemon 재시작 후에도 보려면 bounded JSONL 파일을 직접 연다. 기본 위치는
   `$XDG_DATA_HOME/session-navigation/seek-diagnostics.jsonl`이며,
   `XDG_DATA_HOME`이 없으면
   `~/.local/share/session-navigation/seek-diagnostics.jsonl`이다.
   `SESSION_NAVIGATION_STATE_PATH`를 바꿨다면 그 state 파일과 같은 디렉터리의
   `seek-diagnostics.jsonl`이다. 테스트/특수 설치는
   `SESSION_NAVIGATION_SEEK_DIAGNOSTICS_FILE`로 위치를 바꿀 수 있다.
   예: `tail -n 5 ~/.local/share/session-navigation/seek-diagnostics.jsonl`

메모리 ring은 최근 64건, JSONL은 최근 128건 및 64 KiB로 제한된다.

## Data access and limitations

### Subagents

The outline follows main sessions only. It does not render subagent child
rows, inline child outlines, or **Open tab** actions. Parent `delegate_task`
rows remain as ordinary tool rows with the parent's Hide/Unhide/Summarize
controls. Subagent scopes stay registered server-side for session binding,
but no subagent UI is offered.

Tab following and mobile focus tracking use guarded
**Paseo 0.15.3 UI/runtime internals**, isolated in `client/hostCompat.ts`. There is no
public SDK active-tab API in that version. Known untested versions fail
closed to manual session selection; if version metadata is
unavailable on web, strict DOM guards apply.

The server runs SQLite away from its event loop in an embedded Node Worker. It reads
local session history and writes originals, replacements and hide state to
`~/.local/share/session-navigation/state.sqlite3`, or the XDG data location or
`SESSION_NAVIGATION_STATE_PATH` override. The adapter doing request rewriting must
use the same local state file; there is no cross-machine state synchronization.

Scopes come from persisted registrations and state, including zero-item registered
sessions. OMP binds to registered `omp:` scopes through explicit provider/session
metadata. Legacy `pi:` scopes are display/restore-only. Custom ACP providers bind to
published Hermes scopes with their explicit session/profile (`unknown` branch, with
legacy `default` discovery). Local Hermes timelines and mutable tool records are read
directly from `~/.hermes/.../state.db` in read-only mode (`adapter_targets` and the ACP
timeline back up remote or unmapped sessions).
Manage requires explicit tool-call IDs; it never chooses cleanup targets automatically.

For display-only fallback timelines, the panel publishes the newest canonical timeline
page as soon as it arrives, then accumulates older pages in the background and replaces
the rows once atomically when that read finishes. The outline therefore appears quickly
without rebuilding the whole list for every page; the final successful read is still the
same full chronological session history. Pagination is chained only through continuous,
strictly decreasing cursors in the same epoch. Reset, stale-cursor, gap, rewind,
replacement, epoch mismatch, cursor regression, or a retirement range overlapping rows
already loaded in the same chain stops older-page merging instead of combining
incompatible snapshots; historical retirements outside those loaded ranges remain valid
page metadata. Cancellation stops further page requests; the host RPC itself cannot
cancel an already-started page fetch, but post-cancellation row-cache writes are
suppressed. Each visible panel registers as an independent timeline consumer, so React
Query dedupe cannot drop one panel's scroll callback and hiding or unmounting one panel
does not cancel another panel's scan. A reference-counted per-agent timeline observation
follows the public subscribe/ready/refetch ordering when observation is available. If
subscribe is missing, throws synchronously, or fails readiness, the history scan still
loads rows but publishes them only as incomplete data; that scan is not reused as
complete cache evidence. Rewind, replacement, subscription restore, and
observation-error events are read from the public `{ agentId, event }` envelope because
installed SDK type unions can lag the host runtime. Those events downgrade visible rows
to incomplete while preserving an explicit error state, invalidate both the rows cache
and cached complete history, block the invalidated scan generation's partial and final
writes, and trigger a fresh scan; ordinary stream items do not restart history
pagination. Losing the last observation lease also invalidates cached complete evidence
because a rewind could otherwise occur while no subscription is active. Manual refresh cancels and discards an
in-flight scan generation before invalidation so a late stale result cannot overwrite the
new scan. When completion is proven to be a pure prepend in the same scan or epoch, each
active panel captures scroll position before the atomic row replacement; append-only updates and
epoch replacements are not treated as prepends. A banner distinguishes older-history
loading, partial failure, incomplete cursor states, and refresh failure with preserved
rows. Empty-state copy is computed from React Query `fetchStatus` rather than the
permanent pending state of a disabled scoped list query. Zero filter matches and footer
counts are labeled as partial while older history is not complete rather than presented
as final session totals. A previously complete list is not collapsed back to a partial
tail while a refresh is in flight. Rows are never marked complete after an older-page
failure or cancellation; rows preserved after a failed refresh are tracked separately
from the freshness/completeness of the current timeline read. The plugin's minimum
supported host remains 0.15.3. Official 0.15.3 rewind (non-files) rehydrates the
timeline and publishes a replacement with a new epoch to the subscriber, and a 0.19.1
daemon sends the same folded replacement to legacy clients without
`timelineRewindOperations`; rewind-capable modern clients receive rewind instead. The
plugin therefore treats both replacement and rewind as invalidation evidence rather
than using a host-version gate. A provider-native rewind can commit and then fail to
rehydrate, ending with an observation error and no replacement. The plugin surfaces
that observation error as incomplete/error history; if neither replacement nor an
observation error is delivered, the host does not provide enough evidence for the
plugin to detect the rewind.

The plugin ships its embedded Node worker with the shared engine and YAML parser
bundled inside `server/worker-source.ts`, so no preparation command, runtime
package download, sibling workspace package, or Python installation is required
to load it from Git or npm.

The panel itself does not require an account or separate API key. Session-model
summarization may send the selected original tool output to the model provider
configured in the host. Local state storage does not mean all content stays local.
Measured tokens are shown only when available; missing measurements show a dash.
Destructive commands are excluded from automatic cleanup. Display-only rows remain
read-only. Chat jump remains best-effort for the reasons in the contract above:
deep older-history targets can be slow or time out, rows hidden inside collapsed
host turn-summaries can be unreachable, and the reverse-engineered host path can
break when Paseo changes.
