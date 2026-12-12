# Manage Context for OMP

An npm-style extension for `@oh-my-pi/pi-coding-agent` (tested with 18.18.3).
Hide is deterministic, Summarize uses the session model, and Unhide restores
originals without re-execution. Only outgoing request copies are changed.

## Install

Requires **Bun >=1.4.4** (1.4.4 is tested; older Bun releases are unverified).
The SQLite version actually loaded by OMP must be **3.51.3 or newer**; the
same minimum applies even when the state DB is in DELETE mode. SQLite 3.44.6
and 3.50.7, which carry the WAL fix backports, are not accepted under this
minimum-version policy. If the version cannot be determined or is
unsupported, manage-context does not activate and blocks model requests, so
previously hidden context is never sent in original form without consent. On
macOS, Bun uses the system SQLite by default; installing a newer SQLite alone
does not select it, and it must be specified before OMP opens its first
SQLite DB — it cannot be changed later in the manage-context Worker. See
https://bun.sh/docs/runtime/sqlite for platform-specific behavior.

```sh
omp plugin install @pureliterature/manage-context-omp
```

## What you get (`manage_context` tools & `/manage-context`)

Installing the package registers five tools (main sessions only; subagents
are unsupported). Only outgoing request copies are changed — originals stay
in chat history and are restored by Unhide without re-execution.

- `manage_context` — batch-clean agent-chosen results: `action: "hide"`
  (deterministic rules), `"summarize"` (session LLM), or `"auto"` (summary
  with rule fallback); `keep_lines` keeps single-line substrings (hide only,
  1024 bytes per target).
- `hide_context` — hide one result (`tool_call_id`) with rule excerpts; no LLM.
- `summarize_context` — summarize one result (`tool_call_id`) with the
  session LLM; no rule fallback.
- `list_context_items` — list session items to find ids: `view: "candidates"`
  for cleanup candidates, `"items"` for all items (`query`, `limit` optional).
- `unhide_context` — restore an original by `item_id` without re-executing
  the tool.

The `/manage-context` TUI overlay offers the same operations interactively
in the main session.

![Illustrative /manage-context overlay render](https://raw.githubusercontent.com/pureliture/session-navigation/b57cfb1ba6739cdc246d5173c4aabb6c4281be29/docs/media/omp-manage-context.png)

*Illustrative render of the `/manage-context` overlay — a synthetic example, not a screenshot of a live session.*

Minimal flow:

```jsonc
list_context_items { "view": "candidates" }                       // 1. find ids
manage_context     { "action": "auto", "tool_call_ids": ["<id>"] }  // 2. clean
unhide_context     { "item_id": "<id>" }                           // 3. restore if needed
```

## Build and install from source

From a checkout with Bun installed:

```sh
bun run packages/omp/build.ts
cd packages/omp
bun pm pack
```

The archive contains `index.ts`, bundled `dist/extension.js`, and bundled
`dist/worker.js`. The shared core is included in the worker; no unpublished
workspace dependency, Python executable, or native addon is required. Host
`@oh-my-pi/*` imports remain external. `prepack` rebuilds both artifacts.

For development, use `omp plugin install /absolute/path/to/packages/omp` after
building (OMP links local directories). For an archive, install it with Bun
into OMP's plugin dependency directory, then restart OMP:

```sh
mkdir -p "$HOME/.omp/plugins"
cd "$HOME/.omp/plugins"
bun add /absolute/path/to/pureliterature-manage-context-omp-<version>.tgz
omp plugin list
```

Use the appropriate OMP data/plugin directory for an XDG or named-profile
installation. OMP 18.18.3's installer accepts package names and linked
directories, not local tarball specifications directly.

## Migration from older OMP installations

1. Disable/remove the old manually copied
   `~/.omp/agent/extensions/session-navigation.ts` in every affected profile.
2. In the same OMP profile, check `omp plugin list` and the profile's plugin
   dependency directory for local, linked, or npm-installed copies named
   `@pureliterature/manage-context-omp` or `@pureliterature/session-navigation-omp`.
   Disable/remove those old copies before enabling the new package; the old and
   new package names must not be enabled together in one profile.
3. Install the package and restart OMP. The Python daemon is not launched;
   `SESSION_NAVIGATION_DAEMON` is no longer read.
4. After switching, run `omp plugin list` for that profile and verify that
   `@pureliterature/manage-context-omp` is the only enabled Manage Context package.
5. Keep the same `SESSION_NAVIGATION_STATE_PATH` (or XDG/default state path).
   Never delete the existing database or host history. Python remains necessary
   only for Hermes; Paseo also uses the bundled TS core. If the standalone tool
   was installed, remove it with `uv tool uninstall session-navigation` after
   migration. This removes both the old CLI and `session-navigation-daemon`
   executable from that uv tool installation; it does not uninstall the Hermes
   plugin.

The repository path `extensions/pi/manage-context.ts` remains a thin
development shim. Build the package first; do not copy that relative-import
shim into an autoload directory. The updated shim and packed extension share
a process-global registration guard: the first loaded instance owns tools and
hooks, the second disables itself. An old, already-copied Python-spawning
extension cannot participate in this guard and **must be removed manually**.

Scopes are now `omp:default:<session>:default`, matching the `omp` adapter
registration. On the first valid prepare, an otherwise empty new scope copies
its legacy `pi:default:<session>:default` state, including hidden messages,
pending summaries and identity fences. Original legacy rows are preserved;
later mutations affect the `omp:` scope only. Old item IDs belong to the old
scope; relist to obtain new IDs. This is a one-time import, not bidirectional
synchronization with an old daemon. Paseo discovers the new registered `omp:`
scope; legacy `pi:` scopes remain display/Unhide-only.

## Runtime behavior

SQLite (`bun:sqlite`) runs in a dedicated Bun Worker. Requests serialize;
timeouts/cancellation terminate the worker, invalidate its snapshot generation,
and require a new prepare. Snapshots retain at most 32 sessions. Append requires
the current token, chunks contain at most 64 records / 4 MiB of original UTF-8
text, and duplicate IDs invalidate the snapshot. Client chunks also account for
encoded envelope size and skip individual oversized records.

Pending model work is bounded to four concurrent calls with a shared 25-second
deadline before first-request patches. Cancellation/session switches discard
stale model results; pending settlement uses version CAS. Automatic pending work
may fall back to deterministic Hide. Explicit Summarize is different: it upgrades
an existing rule Hide to an accepted LLM summary, reuses an accepted summary
without another call, and retries factual validation once with English feedback.
If that upgrade fails, it returns an explicit error and keeps the existing Hide
replacement. Both attempts count in usage; Unhide still restores the original.
Headless persistence failures abort; interactive requests
require an explicit abort/originals choice. Heartbeats are published only after
valid session processing; freshness is informational. DELETE remains the default
journal mode under the shared contract.

Five tools, optional boundary reminders and the `/manage-context` overlay
are retained. No automatic target selection or forced cleanup is introduced.

Subagents are intentionally unsupported. At `session_start`, one centralized
`ctx.agent.kind === "sub"` gate prevents activation entirely, including depth-zero
clones/advisors: no tools, rewrite hooks, reminders, worker or database writes.
Tool registration is deferred until this identity is available; subagents do not
claim the duplicate-instance guard or interfere with the main session.

## Development checks

Install package development dependencies for host API types, then:

```sh
npm run typecheck
bun run build.ts
bun test test
```

The packed real-OMP test uses only a loopback stub provider. Adapter tests use
the TS service and Paseo integration. The separate cross-engine conformance
harness uses the repository's Python engine as an oracle; only that harness
and Hermes/Python tests need `.venv`, not the installed extension.
