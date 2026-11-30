# Paseo registry submission draft — Git source

**Status (2026-11-30):** The original submission was approved in `getpaseo/plugins` PR #3590 at pin `353ea920f588848f3a8866a250539fcc03716a88`. The Hermes catalog PR (#161061) is still awaiting review. This file keeps the original submission notes; the current action is the listing thumbnail update below.

Submit through the official template so the issue receives the `submission` label:
`https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml`
Reference: `https://paseo.sh/docs/plugins/publishing`.

> Submitting the form opens an automated review request (`submissions/<issue>.json`). Actual catalog listing (`paseo plugin add pureliture/session-navigation`) happens only after a `getpaseo/plugins` maintainer completes review under `REVIEW.md` and merges the PR.

## Form fields

- **Title:** `Session navigation`
- **Source:** `https://github.com/pureliture/session-navigation/tree/<FILL_AFTER_MERGE>/paseo-plugin`
  - Replace `<FILL_AFTER_MERGE>` with the final 40-character public `origin/main` SHA after the release candidate is merged and pushed.
  - Git subdirectory source needs no npm publication. The public repository must expose the pinned commit.
- **Categories (first is primary):** `Workspaces`, `Utils`. The plugin registers workspace/agent Explorer panels, a `/nav` command, command-center entry and settings screen; it does not register sidebar header/footer items.
- **Requested registry ID:** `pureliture/session-navigation` (override the directory-derived default `paseo-plugin` slug).
- **One-sentence description:** `Browse, hide, summarize and restore session context from Paseo Explorer (Node >=22.13; no Python required).`
- **Repository / directory:** `https://github.com/pureliture/session-navigation`, `paseo-plugin/`
- **Version:** `0.1.0`. **Overview:** shipped `paseo-plugin/OVERVIEW.md`. **Maintainer:** `pureliture`.

## Interface images

Replace the placeholder with the final reviewed SHA and verify public HTTP 200 / `image/png` before submitting:

- `https://raw.githubusercontent.com/pureliture/session-navigation/<FILL_AFTER_MERGE>/docs/media/01-outline-hero.png`
- `https://raw.githubusercontent.com/pureliture/session-navigation/<FILL_AFTER_MERGE>/docs/media/04-preview-original.png`

The images were refreshed from an isolated Paseo 0.18.1 sandbox using synthetic workspaces, actor IDs, and messages. The first shows the current four-button header beside the matching chat and outline; the second shows a hidden message, its original preview, and the Unhide control. `paseo-plugin.json` keeps `"media": []` intentionally; image URLs belong in the submission/review PR.

## Card thumbnail update (2026-11-30)

The plugin `icon` stays the simple, legible glyph at `paseo-plugin/assets/icon.png`; no manifest change is needed. The detailed 512×512 artwork is added as `docs/media/07-session-navigator-icon.png` and becomes the first listing media URL so it renders as the card thumbnail, while the existing interface screenshots remain behind it for the visual-plugin requirement.

- Public URL after push: `https://raw.githubusercontent.com/pureliture/session-navigation/<UPDATE_SHA>/docs/media/07-session-navigator-icon.png`
- Replace `<UPDATE_SHA>` with the 40-character commit that contains this file, verify HTTP 200 and `image/png`, then ask the registry reviewer to put this URL first in `listing.media` for `plugins/pureliture/session-navigation.json`.
- Keeping the artwork out of the `icon` field preserves 32px/64px legibility. The Git source pin may stay at `353ea920…` because the reviewer can add public media URLs without a new plugin release.
- Hermes catalog entry installs only `hermes-plugin/` and has no icon reference, so PR #161061 needs no change.

## Distribution, runtime and data access

- Runtime manifest ID remains `paseo-plugin` to preserve installed state; it is independent of the requested registry ID.
- `server/worker-source.ts` embeds the Node worker, engine and YAML parser. Runtime npm dependencies are zero; `yaml` is a development dependency only. No `build` step, sibling workspace package, runtime download or Python installation is needed.
- Verified with Paseo `0.18.1` in isolated daemons: Git subdirectory installation reached `status: "running"` without a private-submodule credential prompt (`.gitmodules` uses `update = none`); the final candidate list RPC rendered the matching synthetic session and outline. A Hide/Unhide round trip moved versions 13 → 14 → 15 and restored the original bytes and SHA-256 exactly. Current candidate tests: plugin `314 pass / 0 fail`, Node lifecycle `17 pass / 0 fail`; the worker was regenerated from the candidate source.
- Reads local session history; writes originals, replacements and hide state to the local SQLite state file (`SESSION_NAVIGATION_STATE_PATH` or XDG data home). Hide is reversible, not secret erasure; Summarize may send the selected original to the configured host model provider.
- No telemetry, credential-file read, runtime package installation or cross-machine sync. Active-tab following uses guarded Paseo UI internals and fails closed on unsupported versions.

## Reviewer comment (paste after form submission)

```markdown
### Submission notes for reviewer

- Requested registry ID: `pureliture/session-navigation` (override directory-derived slug).
- Categories: `Workspaces` (primary), `Utils`.
- Git source: `paseo-plugin/` at the final pinned `origin/main` SHA; no npm publication required.
- Node `>=22.13`, zero runtime npm dependencies, no Python; embedded worker is in `server/worker-source.ts`.
- Screenshots use synthetic sample data and are pinned to the final SHA (see URLs above).
- Local SQLite state only; reversible hide/summarize; no telemetry or credential-file access.
```

## Remaining actions

1. Paseo listing thumbnail: push this branch, fill `<UPDATE_SHA>` in the card thumbnail section, verify the URL, and ask the registry reviewer to put it first in `listing.media`. The source pin stays at `353ea920…`.
2. Hermes catalog PR #161061 remains open and unreviewed; this icon change does not affect it.
3. npm publication remains optional and unauthenticated (`npm whoami` was previously 401); no publish was attempted.
