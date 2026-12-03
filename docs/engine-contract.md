# Shared engine contract

This is the persistence and mutation reference for the Python Hermes engine and
the TypeScript Node/Paseo and Bun/OMP engines. Implementations must produce the
same identities, replacement bytes, errors and durable state. Hosts retain their
original histories. Only outgoing request copies are projected. Unhide never
executes a tool. Hide is deterministic; Summarize uses the owning session model.

## Versions and adoption

`meta` is a key/value table (`key TEXT PRIMARY KEY, value TEXT`). Current values:

| Key | Value | Meaning |
| --- | --- | --- |
| `schema_version` | `3` | Physical additive schema |
| `engine_protocol_version` | `1` | Shared identity, mutation and policy contract |

Adapter protocol is independently versioned, currently integer `1`. OMP uses a
Bun worker transport, not the removed Python JSONL daemon. The old daemon's
protocol `3` is historical and is not an engine or adapter version.
Only engine protocol 1 is compatible. Unknown, malformed or newer protocols and
unknown schemas fail with `engine_protocol_incompatible` before any DB writes,
including journal changes. Long-lived engine writers recheck before writing.

Existing schema-1 and schema-2 files are adopted **at the same path**.
Migration uses `BEGIN IMMEDIATE`, checks versions again under the lock, creates
missing tables/indexes, updates both metadata keys and commits once. Every DDL
statement is executed individually: Python `executescript()` must not commit a
migration halfway through. Failure rolls back the entire migration. Concurrent
initialization serializes on the same lock. No error may trigger an empty-file
fallback, replacement DB, deletion of originals or silent path change.

## Journal and numeric policy

Default journal mode is **DELETE**, synchronous FULL, busy timeout 5000 ms.
Attempt `PRAGMA journal_mode=DELETE` on open, outside a transaction. SQLite handles
the necessary WAL transition/checkpoint under its own locks. Do not manually
remove WAL/SHM files. If a live reader prevents conversion, inspect the actual
mode. A safe runtime may continue in verified WAL, synchronous NORMAL; retry
conversion on a later open. An unsafe runtime must refuse opening for engine
writes with `unsafe_journal_mode`, not silently continue writing WAL. Recheck on
subsequent writes, since another process can change the mode.

The WAL gate is SQLite >= 3.51.3, or the explicit backports 3.44.6 and 3.50.7.
Bun's Phase-0 SQLite 3.51.0 fails this gate. Journal mode is per database, not per
connection; capability records do not certify that every writer is WAL-safe.

All identifiers and hashes are TEXT; timestamps are Unix seconds (REAL), JSON
columns are TEXT, booleans are INTEGER 0/1. Versions, sequence numbers and counts
are INTEGER. JS drivers must use exact integer reads and reject unsafe Number
conversions; Python ints must not silently become rounded JS Numbers. SQLite
bindings use SQL NULL, not JS undefined. Normalize affected-row counts and busy
errors across drivers. Own transaction boundaries explicitly; Node/Bun autocommit
and Python's implicit DML transactions are not interchangeable APIs.

## Existing durable tables

The following columns remain unchanged by adoption. Composite keys are shown in
parentheses. Absent values retain the existing SQL defaults/NULL semantics.

| Table / key | Columns |
| --- | --- |
| `items (scope_key,item_id)` | `scope_key TEXT`, `item_id TEXT`, `tool_call_id TEXT`, `result_position INTEGER DEFAULT 0`, `content_sha256 TEXT`, `invocation_digest TEXT NOT NULL`, `original TEXT`, `compacted TEXT`, `excerpt_lines TEXT DEFAULT '[]'`, `visibility TEXT DEFAULT 'hidden'` (hidden/visible), `version INTEGER DEFAULT 1`, `tool_name TEXT`, `compaction_source TEXT`, `invocation_snapshot TEXT`, `context_hint TEXT`, `invocation_options_omitted INTEGER DEFAULT 0`, `created_at REAL`, `updated_at REAL` |
| `identities (scope_key,tool_call_id,content_sha256,invocation_digest,result_position)` | key columns TEXT except `result_position INTEGER DEFAULT 0`; `item_id TEXT`, `version INTEGER DEFAULT 1`, `updated_at REAL` |
| `units (scope_key,unit_id)` | `scope_key TEXT`, `unit_id TEXT`, `message_uid TEXT`, `kind TEXT` (user/assistant/tool_call/tool_result), `parent_unit_id TEXT`, `tool_call_id TEXT`, `content_sha256 TEXT`, `char_count INTEGER DEFAULT 0`, `tokens_display TEXT DEFAULT '—'`, `visibility TEXT DEFAULT 'visible'`, `version INTEGER DEFAULT 1`, `updated_at REAL` |
| `calls (scope_key,call_key)` | `scope_key TEXT`, `call_key TEXT`, `prompt_tokens INTEGER`, `completion_tokens INTEGER`, `total_tokens INTEGER`, `cost_usd REAL`, `recorded_at REAL` |

Items also have a unique full-identity tuple matching the identities key.
The listing index is `items(scope_key,created_at,item_id)`; `units(scope_key,message_uid)` is also indexed.
Runtime-only host handles and expiry fields are not durable columns. `excerpt_lines`, invocation snapshots and context
hints use JSON; `original` and `compacted` are literal text, not JSON strings.

## Canonical identities

Scope keys are `adapter:profile:session:branch`. Never infer them from model
arguments, titles, working directories or executable names. The TS OMP adapter uses
`omp:default:<session>:default`; the retired Python daemon used
`pi:default:<session>:default`. On first valid processing, the TS adapter imports
legacy state only into an entirely empty destination scope, under one transaction.
Item IDs and identity references are recomputed for the destination scope; original
legacy rows are preserved. Registrations/target caches are not imported. Subsequent
mutations use only the `omp:` scope: this is not an alias or live synchronization.
Discovery must prefer the registered OMP scope over a legacy history-only scope.

Legacy `pi:*` retention and retirement criteria: read and restore (`unhide`)
compatibility for stored `pi:default:<session>:default` items (including Paseo
scope lookup and `unhide` routing) MUST remain intact so users can inspect and
restore previously hidden items. New hides and adapter registrations under `pi:*`
remain disallowed (`adapter_not_detected`). This `pi:*` compatibility mapping MUST
NOT be removed until either a dedicated migration tool moves all remaining `pi:*`
rows into `omp:` scopes or legacy SQLite databases containing `pi:*` scopes are
formally retired.
Hermes's canonical branch remains **unknown**:
`hermes:<profile>:<session>:unknown`. Keeping this suffix preserves existing
item hashes and hidden state. A compression-created session ID is a new scope;
in-place compression that keeps the host session ID keeps the same scope. The
live Hermes ACP manual-compression probe kept its ID stable. Native ACP fork
created a new ID/scope without copying hidden state; see the
[live verification](phase6-live-verification.md) for the tested paths and limits.

For adapter discovery, `:default` and `:unknown` are Hermes aliases. Exact stored
scope wins; only when absent may discovery consult the other suffix. Return the
resolved stored scope to callers, who must use it **before hashing or mutations**.
Never rewrite stored scopes/item IDs, merge two existing scopes, duplicate hidden
items or treat other adapters' branch names as aliases. Ordinary item access
remains exact-scope access; aliases do not change generic `Scope` semantics.

Canonical JSON is exactly Python's
`json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))`.
Object keys sort by Unicode code point, arrays retain order, text is not Unicode
normalized, UTF-8 is used without a BOM. Preserve Python-compatible number and
escape rendering (including integral floats); plain JS `JSON.stringify` is not
a sufficient general-purpose replacement. Adapter-filtered invocations normally
contain strings, booleans and bounded integers. Non-finite numbers and invalid
UTF-8 cannot be interoperable invocation inputs.

* `content_sha256 = SHA256(UTF8(original))`, lowercase 64-character hex.
* Invocation is the adapter-filtered `{tool_name,arguments}` object. Digest its
  canonical JSON, adding `omitted_options` only when the omitted-options object
  is nonempty. Do not hash an empty omitted-options object.
* Item hash input is `scope + NUL + call_id + NUL + content_sha256 + NUL +
  invocation_digest + NUL + decimal(result_position)`. ID is `item_` plus the
  first 16 hex characters of SHA256. Result positions are zero-based.
* Message ID: `msg_` + first 16 hex characters of SHA256 of
  `scope + NUL + 'msg' + NUL + message_uid`.
* Pair ID: `pair_` + first 16 hex characters of SHA256 of
  `scope + NUL + 'pair' + NUL + call_id + NUL + content_sha256`.

Full identity, not the shortened item ID or content hash alone, fences mutations
and projection. Original SHA must match the outgoing slot before replacement.
Adapters reject ambiguous/unpaired calls, unsupported invocations and failed tool
results; engine protection rules still apply to published targets.

## Adapter registration

`adapter_sessions` columns are all NOT NULL except that SQLite's TEXT primary-key
semantics apply: `scope_key TEXT PRIMARY KEY`, `adapter_id TEXT`,
`adapter_protocol INTEGER`, `capabilities TEXT`, `enabled INTEGER CHECK(0,1)`,
`instance_id TEXT`, `last_seen REAL`. Capabilities is canonical JSON containing
boolean `hide`, `summarize`, `unhide` keys. Unknown capability names grant nothing.
It may also carry `protection_only: true` (the row redacts but never projects
new hides) and `bundle_fingerprint`, the hex source fingerprint of the loaded
bundle. The fingerprint bound is at most 128 UTF-16 code units (TypeScript
`String.length` semantics; the Python side measures the same units, so both
implementations accept exactly the same values).
Capabilities JSON may additionally contain `linkage`, an object with nullable
`parent_scope`, `tool_call_id` (the parent's delegation call) and `subagent_id`
(the provider's child ID). This uses the existing extensible JSON column: no
physical schema or engine protocol bump is needed. Old registrations expose null
link fields. Registration, scope listings and `childScopes(parent_scope)` /
`child_scopes(parent_scope)` return these fields. Child lookup matches the exact
parent scope, not a branch alias. Heartbeats preserve previously bound linkage
when fields are omitted/null, including across process restart.

`adapter_control` (`adapter_id TEXT PRIMARY KEY`, `enabled INTEGER NOT NULL
CHECK(enabled IN (0,1))`, `revision INTEGER NOT NULL`, `updated_at REAL NOT
NULL`) is the operator kill-switch per adapter. `set_adapter_control` /
`setAdapterControl` bumps `revision` and syncs `adapter_sessions.enabled` for
that adapter; reads go through `get_adapter_control` / `getAdapterControl`.
`register_adapter` heartbeat writes also persist `protection_only` and
`bundle_fingerprint` when the adapter reports them.

Native child scopes retain normal host identity formats. OMP derives the parent
native session from the child's `parentSession` transcript header, never the
registry label `Main`. The parent task result binds progress IDs to its exact
tool call; before that result exists, the child's call link can be null. Parent
and child extension ownership is session-specific. Re-emitted `session_start`
does not clear hidden state. Children collect/project and can settle summaries
using their own session model, but register no model tools, guidance, boundary
reminders or TUI overlay. Depth-zero clones/advisors remain inert.

Hermes binds each delegate call through a plugin-owned ContextVar and its public
`subagent_start` hook. Batch siblings share that call ID; nested calls replace it
only in their execution context. Child request copies omit navigation schemas,
supervision guidance and reminders, while preserving original history. Backend
child registration does not imply a native Paseo child tab exists.

Task completion can precede child extension initialization. `linkChildren` /
`link_children` atomically binds already registered children and retains unmatched
IDs in the parent's capabilities `pending_children` map. Child registration
consumes that binding in the same write transaction. Heartbeats retain pending
bindings, so either event ordering and separate worker processes produce the
same durable child linkage without guessing from task text.

Adapters publish their own registrations, never Paseo's history scanner. Upsert
on first sight for a scope/instance, any capability/protocol/enabled change, or
after **300 seconds**; unchanged observations before then do not update the row.
Instance IDs distinguish adapter registration lifetimes. Last seen is informative
only, never a TTL or proof of process liveness. Eligibility requires a matching
record, compatible adapter protocol, enabled=true and the requested capability.
Unhide of an already-hidden item remains allowed without a live registration.
Do not copy registrations or target caches on fork; child adapters publish anew.

Hermes advertises only supported request modes while enabled and projecting.
While disabled, capabilities report disabled: tools refuse mutations and the
middleware applies only the protection-only rewrite. Because Hermes exposes no
public `llm_request` middleware enumeration API, the default adapter does not
observe competing middlewares (recording `other_middlewares` as `None`, logged
as `unknown`, never `0`) and still applies active rewrites; safe coexistence
and exclusive rewrite ownership are not guaranteed. When an explicit counter is
injected on `PluginState`, its count is annotated in the trace
(`other_middlewares`) without revoking capabilities. Summarize is advertised only
with a session summarizer; Hide needs no LLM. Profile and session are bound by the
host callback. ACP launch/viewer processes alone must not advertise projection.

## Published targets

`adapter_targets` has primary key `(scope_key,item_id)`; all columns are NOT NULL:

| Columns | Type / meaning |
| --- | --- |
| `scope_key`, `item_id`, `tool_call_id` | TEXT, full owning scope and identity |
| `result_position` | INTEGER, zero-based |
| `invocation_digest`, `invocation_snapshot` | TEXT, verified digest and canonical filtered invocation JSON |
| `original`, `content_sha256`, `tool_name` | TEXT, literal original and verified SHA/name |
| `options_omitted` | INTEGER DEFAULT 0, whether identity includes omitted options |
| `created_at`, `seq` | REAL timestamp, INTEGER monotonically increasing insertion sequence within retained scope |

Index `(scope_key,seq)`. The adapter verifies SHA and invocation digest (including
omitted options) before publication. Publication requires an enabled compatible
Hide registration. Hermes publishes only successful, uniquely paired, supported,
policy-eligible fresh originals, excluding destructive commands and protected
errors. Invalid identity rejects the entire publication batch. Replays
do not overwrite an existing target or refresh its sequence/creation time.

Keep at most **256 targets / 4 MiB** of UTF-8 original plus invocation JSON bytes
per scope. Skip individual oversized targets; prune oldest insertions until both
bounds hold, in the same transaction as publication. This cache is not history:
eviction never deletes items/originals already hidden. Empty batches create no
items. **Never seed items with empty replacements.** A remote surface must resolve
the scope, require capability, prefer a verified `adapter_targets` entry when
available (using its verified `original`, `content_sha256`, `invocation_digest`
and `options_omitted`), and fall back only to the complete host original history
(`.jsonl` / `state.db`) rather than reconstructing host invocations from
truncated UI previews.

### Policy boundary: agent tool calls vs. Paseo manual hides

* **Agent tool calls** (`manage_context`, `hide_context`, `summarize_context`):
  enforce every engine and adapter refusal gate (`not_long`,
  `protected_error`, `sensitive_invocation`, `invocation_too_large`,
  `destructive_command`, `content_tampered`, `invalid_invocation_order`,
  `invocation_conflict`) without override.
* **Paseo direct user manual hides** (`explicit_user_hide` with `mode="hide"`):
  manual hide is a separate operation, not engine compaction. It evaluates no
  advisory or compaction policy (`not_long`, `protected_error`,
  `sensitive_invocation`, `invocation_too_large`, rule selection, excerpt
  generation). The replacement is a single line
  `[hidden: <tool_name> <call_id>]`; the original output is kept for preview and
  unhide, and the invocation snapshot is not stored. `sensitive_invocation` and
  `invocation_too_large` are persistence guards, and manual hide must not defeat
  them by writing the snapshot. Integrity, safety and concurrency fences
  (`destructive_command`, `content_tampered`, `invalid_invocation_order`,
  identity fencing `invocation_conflict`, and optimistic version CAS) remain
  strictly enforced and are never bypassed.
* **Paseo manual summarize pending** (`summarize_pending`): still evaluates the
  advisory gates with the override list above and produces the rule/excerpt
  replacement, because summarize depends on compaction policy.

## Mutations, summaries and batches

New hidden items start at version 1. Original, replacement and identity fence are
persisted together. Concurrent insertion must not overwrite an item. Updates use
`WHERE scope_key=? AND item_id=? AND version=?`; zero affected rows is
`version_conflict`. Expected version against a missing item is also a conflict.
Successful transitions increment version exactly once. Callers that omit an
expected version still perform an optimistic CAS against their observed version.
Unhide changes visibility, not originals, and never re-executes a tool.

Explicit Summarize upgrades an existing rule/Hide replacement using the complete
stored original. An accepted summary (`llm` or settled `llm_summary`) is cached:
return it without a new model call. A successful upgrade replaces only the
compaction fields and increments the captured version once. Validation failure
returns `verification_failed` while leaving the Hide replacement and version
unchanged. Never label a cached rule replacement as an accepted summary.
An intervening Unhide or other mutation wins: return `version_conflict`, not a
retry against the newer version. Model calls run outside SQLite transactions.

For a returned summary that fails factual validation, make exactly one additional
request using the same complete original and English feedback identifying the
unsupported numeric tokens, identifiers, paths and required/critical source facts.
Do not infer counts, convert units, or relax validation. Validate the second result
with the same checks; a second failure returns the existing failure status. No
retry for transport errors, unavailable models, input budget refusal, compression
insufficiency or CAS conflicts. Record usage/cost for both returned model calls,
including rejected responses. Generic Python summarizers receive feedback in
`context.validation_feedback`; TS summarizers receive an optional fourth argument.
Host adapters that validate their own responses own that single retry; the engine
must not multiply attempts after an adapter reports its final failure.

An explicit cross-surface Summarize first stores a valid rule hide with source
`summarize_pending` and its filtered invocation snapshot. The owning adapter
fulfils pending entries seen in its current verified request, using its existing
session model outside DB transactions. No available model, model failure or
invalid summary settles to `explicit_user_hide`, preserving the rule replacement.
Valid text settles to `llm_summary`. Both settlements require the captured pending
version and hidden visibility; an intervening unhide/re-hide wins. Revalidate
critical facts, grounding and smaller-than-original size before committing. The
same outgoing request must use the settled replacement (or originals after a
concurrent Unhide). Do not replay a settled model request on the next callback.

User-selected mutation batches deduplicate full target IDs, preserve caller order
and return a result per target; one refusal does not undo independent successes.
No implicit target selection, forced cleanup or model call in Hide. Publication
and migration are different: each is atomic as a whole, not partial-success.
Summary model calls never hold a SQLite transaction. CAS conflicts are returned,
not retried against a newly observed version without a new user decision.

## Error contract

| Code | Meaning |
| --- | --- |
| `engine_protocol_incompatible` | Unknown/malformed/newer engine or schema; no adoption or fallback DB |
| `unsafe_journal_mode` | WAL remains and runtime fails safety gate; refuse writes |
| `db_error`, `db_full` | Persistence/locking failure, disk full respectively |
| `version_conflict` | Missing/stale expected version or losing concurrent insert |
| `not_found`, `not_pending` | No target, or summary entry no longer pending |
| `adapter_unavailable` | Publication without a compatible enabled Hide owner |
| `invalid_adapter_registration`, `invalid_target_identity` | Invalid ownership or publication evidence |
| `verification_failed`, `summarizer_unavailable` | Invalid/model-unavailable summary; preserve rule hide |
| `history_too_large` | Host history exceeds the load limits (256 MiB or 100k rows); no partial timeline is returned |
| Policy/identity refusals | Existing `protected_*`, `unsupported_tool`, `invalid_invocation`, `invocation_conflict`, `ambiguous`, `keep_lines_conflict`, etc. retain their established meaning |

Python persistence exceptions expose `.code`; JSON transports preserve it rather
than relabel protocol/journal refusals as `db_error`. Busy errors normalize to
`db_error` with no successful mutation. Middleware persistence failures preserve
the outgoing originals and report loudly; host fail-open is not a persistence
success. Never log original result bodies or invocation arguments as diagnostics.

## File permissions

Every driver (`NodeDriver`, `BunDriver`, Python `open_db`) applies mode `0600` to
the state database on open. Existing files are tightened on the next open, so a
one-time manual `chmod` is unnecessary. The chmod is best-effort on filesystems
that do not support it. This is defense against path relocation and backup
copies; it does not isolate processes running as the same user.
