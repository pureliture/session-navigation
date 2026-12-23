<p align="center">
  <img src="docs/media/promo/01-hero.png" width="900" alt="Paseo chat beside the Session Navigation outline and Preview panel">
</p>

# Session Navigation

Find past replies and tool results beside your Paseo chat, open them in **Preview** without scrolling back, and trim verbose tool outputs without losing the originals. The Paseo panel works out of the box with no adapter required; installing the optional **OMP** or **Hermes** plugin adds `manage_context` (alongside `hide_context`, `summarize_context`, `list_context_items`, and `unhide_context`), `/manage-context` in OMP, and `/nav` in Hermes.

[Install in Paseo](#paseo-plugin) · [OMP and Hermes](#installation) · [Screenshots](#screenshots) · [Usage](#usage) · [Korean docs](docs/README.ko.md)

## Core Features

| Feature | Description |
| --- | --- |
| **Session outline** | Open a live list of user messages, agent replies, and grouped tool runs in Paseo Explorer beside the conversation. Follow the visible session or pin an agent. |
| **Read-only Preview** | Inspect command inputs, test outputs, and long tool responses in Preview without scrolling back through chat history. |
| **Jump to chat** | Best-effort scroll/focus to mounted or reachable rows using the host Chat Outline Rail or fallback pagination when available. |
| **Hide & Summarize** | With an OMP or Hermes adapter, shorten what goes into the next model request using rule-based **Hide** (`keep_lines` supported) or session-model **Summarize**. |
| **Reversible Unhide** | Host chat history and originals stay intact in local SQLite. Restore any item via **Unhide**, `unhide_context`, or `/nav unhide` without rerunning tools. |
| **Agent cleanup (`manage_context`)** | Installing the OMP or Hermes adapter exposes `manage_context`, `hide_context`, `summarize_context`, `list_context_items`, and `unhide_context` so agents can batch-clean finished outputs. |
| **Host commands (`/manage-context`, `/nav`)** | Manage hidden items directly in the session through OMP’s interactive `/manage-context` TUI overlay or Hermes’s `/nav` commands. |
| **Local SQLite engine** | Embedded Node worker (Paseo), Bun worker (OMP), and vendored Python engine (Hermes) store state locally with zero external sync or standalone daemon. |

## Screenshots

| | |
| --- | --- |
| ![Everything included in Session Navigation](docs/media/promo/02-features.png) | ![Browse replies and tool runs beside your Paseo chat](docs/media/promo/03-outline-preview.png) |
| ![Compare compact model copy against preserved original output](docs/media/promo/04-hide-restore.png) | ![Clean context autonomously with manage_context, /manage-context, and /nav](docs/media/promo/05-omp-hermes.png) |

<details>
<summary>Watch the 23-second demo and inspect the full Preview panel capture</summary>

![In Explorer, expand the tool group, select a result, and open Preview to read its output.](docs/media/session-navigation-demo.gif)

[See the full Preview panel](paseo-plugin/assets/preview-original.png)

</details>

## Installation

Paseo and OMP use the bundled TypeScript engine; neither requires Python. The Python engine remains available for Hermes. The former `session-navigation` CLI and `session-navigation-daemon` entry points have been retired; upgrade host packages instead of installing standalone CLI executables.

### Paseo plugin

Requires **Paseo 0.15.3+** and **Node.js 22.13+** on the machine running Paseo. No Python installation is needed.

In Paseo **Settings**, select **Plugins** under **Host**, open the **⋯** menu at the top right, and choose **Turn on plugins** (if the menu shows **Turn off plugins**, they are already enabled).

```bash
paseo plugin add pureliture/session-navigation
```

1. If Paseo prompts whether to allow the plugin, choose **Allow**.
2. Open an existing chat, then choose **+ → Session navigation** in the right-hand **Explorer**.
3. Expand grouped tool calls if needed, select an item, and open **Preview** at the bottom. You can also open the panel via **Cmd/Ctrl+K → Open session navigation** or **/nav**.

You don't need an adapter to browse or read results. **Hide** and **Summarize** require installing the OMP or Hermes adapter below and an eligible item. The command installs the reviewed release from the [official Paseo listing](https://paseo.sh/plugins/pureliture/session-navigation); see [the Paseo technical guide](docs/paseo-plugin.md) for advanced behavior and troubleshooting.

To install from a local source checkout instead:

```bash
(cd paseo-plugin && npm ci)
paseo plugin add "$PWD/paseo-plugin"
paseo plugin ls
```

### OMP (oh-my-pi) extension

Installing the OMP extension registers `manage_context` (alongside `hide_context`, `summarize_context`, `list_context_items`, and `unhide_context`) and adds the interactive `/manage-context` TUI overlay.

Tested with `@oh-my-pi/pi-coding-agent` **18.18.3** and **Bun 1.4.4** (requires Bun **>=1.4.4**).

The SQLite version actually loaded by OMP must be **3.51.3 or newer**; this minimum also applies when the state DB is in DELETE mode. On macOS, Bun uses the system SQLite by default, and installing a separate SQLite executable alone does not change the loaded SQLite version. See [the OMP installation guide](packages/omp/README.md#install) for details.

```bash
omp plugin install @pureliterature/manage-context-omp
```

For development, build and install from a checkout:

```bash
(cd packages/omp && bun install)
bun run packages/omp/build.ts
omp plugin install "$PWD/packages/omp"
```

Restart OMP, or run `omp --extension "$PWD/packages/omp"` to load the built package once without installing.

For a packed local archive, run `bun pm pack` in `packages/omp`, then `bun add /absolute/path/to/pureliterature-manage-context-omp-<version>.tgz` in `~/.omp/plugins` (create that directory first), restart OMP, and check `omp plugin list`. OMP 18.18.3 does **not** accept local tarballs via `omp plugin install`.

Before migrating, remove or disable any old manually copied `~/.omp/agent/extensions/session-navigation.ts` in affected profiles so it cannot bypass the duplicate-load guard. `extensions/pi/manage-context.ts` in this repo is a thin development shim, and `SESSION_NAVIGATION_DAEMON` is no longer used. See [OMP packaging and migration](packages/omp/README.md) for packed-archive installation, preserved `pi:` state import into `omp:` scopes, and tests. Compatibility with upstream **pi** has not been tested.

### Hermes plugin

Installing and enabling the Hermes plugin registers all five context tools — including `manage_context`, `hide_context`, `summarize_context`, `list_context_items`, and `unhide_context` — plus `/nav` session commands.

Requires **Hermes >=0.20.1** (API-availability floor; live verification used the source commit noted below). Install from the official Hermes plugin catalog (catalog key `session-navigation`; installed manifest ID `manage-context`):

```bash
hermes plugins install session-navigation
hermes plugins enable manage-context
hermes config set plugins.entries.manage-context.settings.enabled true
```

Or install directly from Git at a reviewed **40-character commit SHA** (catalog and Git routes both target `hermes-plugin/`, not the repo root or Python wheel):

```bash
hermes plugins install pureliture/session-navigation/hermes-plugin --ref <REVIEWED_40_CHAR_SHA> --no-enable
hermes plugins enable manage-context
hermes config set plugins.entries.manage-context.settings.enabled true
```

Live ACP verification used Hermes source commit `cdf7ea4d0893e3cdd4ea9b2c12a554bda1164dd8` (earlier plugin tests used `109fd8161a509db5a00942152ba48882e446e8b0`). Host plugin activation and `plugins.entries.manage-context.settings.enabled` are separate; until enabled, tools return `disabled` and do not record or modify requests.

After updating, restart any running **Hermes gateway completely** as well as reopening the CLI (module reload does not clear Python's global `session_navigation` / `session_navigation_hermes` cache, and fingerprint checks reject mixed copies). See [the Hermes guide](docs/hermes-plugin.md) for profile/upgrade setup.

### Upgrade / migration

1. Stop affected OMP/Hermes sessions and back up SQLite state (`SESSION_NAVIGATION_STATE_PATH` or default XDG data path). Do not delete the database or host history.
2. Remove any legacy manually copied OMP extension across profiles, install `@pureliterature/manage-context-omp`, update the Paseo plugin, and remove obsolete daemon-path overrides.
3. Remove the retired standalone CLI/daemon tool package if present:
   ```bash
   uv tool uninstall session-navigation
   ```
   This cleans up legacy `session-navigation` and `session-navigation-daemon` executables; it is a migration step for older setups, not a substitute for installing the Hermes plugin.
4. Fully restart Hermes and its gateway after updating the plugin.

## Usage

Installing the **OMP** or **Hermes** plugin gives you and your agent five context tools (`manage_context`, `hide_context`, `summarize_context`, `list_context_items`, and `unhide_context`), plus `/manage-context` (interactive TUI overlay) in OMP and `/nav` in Hermes.

In Paseo, use **Hide** / **Summarize** / **Unhide** on Outline rows and compare the model copy against the original in **Preview**. In Hermes, run `/nav` commands in the same conversation:

```text
/nav list
/nav messages
/nav hide 1
/nav unhide 1
/nav hide-msg 1
/nav unhide-msg 1
```

Numbers refer to display numbers from the most recent `/nav list` or `/nav messages`; see [the human supervision guide](docs/hermes-human-supervision.md) for numbering and restore rules.

After completing a unit of work, agents can inspect candidates and clean finished tool results autonomously:

```text
list_context_items({view: "candidates", limit: 30})
manage_context({tool_call_ids: ["selected-id-1"], action: "hide", keep_lines: ["AssertionError"]})
manage_context({tool_call_ids: ["selected-id-2"], action: "auto"})
manage_context({tool_call_ids: ["selected-id-3"], action: "summarize"})
unhide_context({item_id: "<item_id>"})
```

- `manage_context` cleans selected `tool_call_ids` (`hide`, `auto`, or `summarize`; `keep_lines` retains single-line substrings on `hide` only), `unhide_context` restores originals by `item_id` without re-running tools, and `hide_context` / `summarize_context` target a single `tool_call_id`.
- `hide` uses deterministic rules (preserving key assignments and evidence), `summarize` uses the current session model, and `auto` prefers model summarization with a rule-based fallback.
- OMP manages `read` / `bash` results; Hermes manages permitted `terminal` / `read_file` / `search_files` results. Destructive commands are excluded from automatic management. Without a session model, summarization fails with `summarizer_unavailable`.

<details>
<summary>Engine and adapter details</summary>

- Hide, Summarize, and Unhide tool results and user/assistant messages with state persisted in SQLite while keeping host originals intact.
- Open **+ → Session navigation** in Paseo Explorer; follow the visible session or pin an agent.
- `summarize` / `auto` batches chronological steps with rolling carry-over across 32 KiB chunks and bounded >32 KiB per-step excerpts, storing self-contained 1-line step traces plus a consolidated `[Sequence summary]` on the final step while preserving independent per-item Unhide.
- A bounded full-candidate ID reminder note attaches strictly after non-mutation tool execution once >=32 KiB of newly added eligible output accumulates (re-arming on cleanup or +100 KiB intra-turn growth, suppressing post-Unhide growth). The note is transient (not saved to history) so agents can call `manage_context` directly.
- Explicit Summarize upgrades an existing rule Hide replacement to an accepted LLM summary idempotently; failed upgrades return an explicit error and keep the existing replacement intact. See [behavior and measurement limits](docs/evaluation/improvements.md).
- Usage figures show host-supplied usage or `—` when unavailable; next-request byte estimates are distinct from measured token usage.

</details>

## Data and safety

### Subagent support

The outline follows main sessions only. It does not render subagent child rows, inline child outlines, or **Open tab** actions. Parent `delegate_task` rows remain as ordinary tool rows with the parent's Hide/Unhide/Summarize controls. Subagent scopes stay registered server-side for session binding, but no subagent UI is offered.

Active-session tracking on mobile/compact layouts relies on guarded **Paseo 0.15.3 runtime/UI internals** isolated in `client/hostCompat.ts`. Known untested host versions or ambiguous/malformed tabs fall back safely to the session chooser. When version metadata is absent on web, the guarded DOM shape is required; no public SDK active-tab API exists in 0.15.3. See [backend evidence](docs/subagent-backend-verification.md).

### Jump-to-chat contract

Jump-to-chat is a best-effort enhancement, not a guaranteed navigation API. Paseo 0.15.3 exposes no public plugin API for revealing a timeline item. When the desktop host renders its Chat Outline Rail, the plugin first uses that host UI: it chooses the nearest prompt tick at or before the target timeline sequence, clicks it, and lets the host perform its centered-window fetch and reveal. If the rail or a daemon-timeline sequence is unavailable, or the target does not mount after the click, the plugin falls back to undocumented renderer internals: virtualized DOM scanning plus synthetic scroll and wheel events that prod older-history pagination. Any Paseo update can break either host-internal path.

- **Expected to work:** outline browsing and read-only Preview, plus jumps to rows that carry a usable ID/identity and are already mounted or reachable in the currently loaded/scrollable chat range.
- **Expected to be slow:** fallback jumps needing older-history pagination in long sessions (configurable **Deep jump time limit**: 5, 10, 20, or 30 seconds; default 10s).
- **Impossible today:** rows without a usable ID/identity or rows inside Paseo collapsed turn-summaries with no separate row identity.
- **Degradation:** outline and Preview remain usable even when jump-to-chat fails; see `docs/proposals/paseo-chat-navigation-api.md`.

### Storage and privacy

- Original host history remains intact; only the outgoing model request copy changes. **Hide is not a permanent deletion or secret-erasure feature.**
- Originals, replacements, and hide state live by default in `~/.local/share/session-navigation/state.sqlite3` (override via `XDG_DATA_HOME` or `SESSION_NAVIGATION_STATE_PATH`). Processes sharing state must point to the same path on the same machine.
- Paseo runs an embedded Node Worker, OMP runs a Bun Worker, and Hermes uses its managed Python runtime. There is no network sync, self-update, or runtime download.
- Summarization may send selected original content to the **session model provider configured in the host**.
- On DB errors, OMP non-interactive execution stops the request; Hermes middleware has no abort contract, so original requests may proceed (signaled via error logs and notices). Do not use this as a sensitive-data blocking tool.
- WAL mode is used with SQLite 3.51.3+ or fixed 3.44.6/3.50.7 lines; older SQLite versions use a rollback journal.

## Architecture

| Path | Responsibility |
| --- | --- |
| `src/session_navigation/` | Python engine and SQLite store used by Hermes |
| `packages/core/` | Shared TypeScript engine and Node/Bun SQLite drivers |
| `packages/omp/` | Bundled OMP extension, worker service, tools and `/manage-context` UI |
| `extensions/pi/manage-context.ts` | Thin legacy development shim |
| `paseo-plugin/` | Paseo client panel, capability-gated server RPC and embedded Node worker |
| `adapters/hermes/` | Hermes tools, middleware, `/nav`, and usage footer |
| `hermes-plugin/` | Hermes-only distribution: manifest, loader, LICENSE and vendored Python packages |

## Development and testing

```bash
uv sync --frozen --dev
uv run pytest
bun run packages/omp/build.ts
bun test packages/omp/test
cd paseo-plugin
bun install --frozen-lockfile
bunx tsc --noEmit
bun test
```

Check Python distributions with `uv build` from the root and Paseo package contents with `npm pack --dry-run --ignore-scripts` in `paseo-plugin/`. After changing core or Paseo worker/service sources, run `npm run build` in `paseo-plugin/` and commit the generated `paseo-plugin/server/worker-source.ts`. Regenerate the gallery and promo visuals with `uv run --no-project --with pillow python docs/media/generate_gallery.py`.

Canonical Python sources stay in `src/session_navigation/` and `adapters/hermes/`. Run `uv run python tools/sync_hermes_vendor.py` to synchronize both into `hermes-plugin/vendor/`; `uv run python tools/sync_hermes_vendor.py --check` verifies parity.

## Distribution and publication

The Paseo npm package is at **0.1.1**, and the Hermes catalog entry is at **0.1.0**. The [OMP npm package page](https://www.npmjs.com/package/@pureliterature/manage-context-omp) is the reference for the latest published OMP release. Release only a reviewed, merged commit; there is no automated GitHub Actions publishing workflow.

| Host | Distribution channel | Install command |
| --- | --- | --- |
| OMP | Public npm `@pureliterature/manage-context-omp` | `omp plugin install @pureliterature/manage-context-omp` |
| Paseo | [Reviewed Paseo listing](https://paseo.sh/plugins/pureliture/session-navigation) | `paseo plugin add pureliture/session-navigation` |
| Hermes | Official plugin catalog (`session-navigation`, `subdir: hermes-plugin` at a reviewed 40-char SHA) | `hermes plugins install session-navigation` |

See [the release checklist](docs/release/checklist.md), [Paseo listing update guide](docs/release/paseo-submission.md), [Hermes catalog entry](docs/release/hermes-catalog.yaml), [Hermes review disclosure](docs/release/hermes-pr-body.md), and [Hermes installation details](docs/hermes-plugin.md). Official policies: [Paseo publishing](https://paseo.sh/docs/plugins/publishing), [Paseo review](https://github.com/getpaseo/plugins/blob/main/REVIEW.md), [OMP installation](https://github.com/can1357/oh-my-pi/blob/main/docs/plugin-manager-installer-plumbing.md), [Hermes catalog](https://github.com/NousResearch/hermes-agent/blob/main/plugin-catalog/README.md).

## Evaluation

Evaluation methods and summaries are public, while raw run artifacts live in the private `eval/results/` submodule (not required for normal installation or tests; see [the evaluation guide](eval/README.md)).

**Less context, without deleting history—not a claim of smarter answers.**

### Plugin off vs on

In the latest [DeepSeek evaluation](docs/evaluation/results-v4-current.md#autonomous-adoption-and-hybrid-sequence-summary-revalidation-2026-11-16-8dc53fe), eight 25-turn autonomous sessions ran across OMP and Hermes, alongside eight 3-turn component trials:

| Measure | Off (`A`) | On (`B`) | Change |
|---|---:|---:|---:|
| Total prompt tokens | 23.21M | 20.27M | **−12.7%** |
| Uncached input tokens | 3.21M | 2.55M | **−20.5%** |
| Output tokens | 287,668 | 139,519 | **−51.5%** |
| Hermes irreversible native compactions | 28 | 4 | **−85.7%** |
| Cost at $0.120/M uncached input | $0.589 | $0.429 | **−27.2%** |
| Cost at $0.006/M uncached input | $0.223 | $0.138 | **−38.1%** |

GPT-4.1 reference pricing yields a 19.5% reduction; the plugin-on cache hit rate was 87.4%. Autonomous cleanup ran in **8/8** sessions (**182/189 = 96.3%** disposable outputs cleaned across 78 boundaries), with **0/235** stored-original mismatches and **12/12** component fact retention on both Hide and Summarize.

### Other measurements

| Experiment | Result | Scope and limitation |
|---|---|---|
| Tool-result share | **70–81%** of outgoing prompt tokens | Captured runs only; see [measurement details](docs/evaluation/context-share.md). |
| Sequence Summarize | **332.9 → 5.9 KiB (−98.2%)**, 12/12 summaries | One 12-step sequence with three outputs >32 KiB (3 rolling chunks, 6.3s, 50.2% lower summary cost). |
| Synthetic focus replay | **97–98% fewer** prompt tokens | Five seeds; short 15/15, long Hide 14/15 vs RAW 15/15; [results and caveats](docs/evaluation/results-focus.md). |
| Live OMP, native compaction disabled | **54% fewer** aggregate B prompt tokens; 3/3 vs 3/3 | Small non-causal sample (2 of 3 B sessions cleaned); [live results](docs/evaluation/results-focus.md#part-b-live-omp-native-compaction-disabled). |

We do **not** claim improved accuracy or guaranteed cost savings on every workload (`n=4` long sessions per host); every mid-session edit invalidates the prompt-cache prefix from its first changed position onward, which batching mitigates but does not eliminate. [Latest evaluation](docs/evaluation/results-v4-current.md) · [v2 failures/costs](docs/evaluation/results-v2.md) · [v4 baseline](docs/evaluation/results-v3.md) · [reproduction harness](eval/README.md) · [earlier v1 results](docs/evaluation/results.md).

## Contributing

Bug reports should include host/version, reproduction steps, expected behavior, and sanitized logs. Add tests for code PRs, keep `hermes-plugin/vendor/` synced when editing Python adapters, never mutate or delete host originals, and use sample data in UI screenshots. Sample screenshots appear in the [navigator usability evaluation](docs/evaluation/navigator-usability.md).

## License

[MIT](LICENSE). Host projects and dependencies retain their own licenses.
