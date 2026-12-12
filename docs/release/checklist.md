# 0.1.0 release checklist (OMP package 0.1.1)

**For the publisher to run after review/merge.** These commands are not an
authorization for automation to publish or submit. Preparation has not published
packages, opened a release PR, or contacted either registry/catalog.

## 1. Select the reviewed release

- [ ] Merge the reviewed release-preparation changes first; use an up-to-date,
  clean checkout of that merged commit, not a disposable task branch.
- [ ] Use `npm whoami` only to confirm the publishing identity. Separately confirm
  publish permission for the `@pureliterature` scope, any required 2FA/security-key
  challenge, and whether `@pureliterature/manage-context-omp` conflicts with an
  existing private package; `npm whoami` alone proves none of those. Do not paste
  tokens into logs, save them in artifacts, or commit npm credentials.
- [ ] Requirements: Bun >=1.4.4; Node >=22.13; verified hosts OMP 18.18.3 and
  Paseo 0.15.3; Hermes >=0.20.1 (API floor, not old-version live acceptance).
- [ ] Back up state and follow the README's daemon-retirement migration.
- [ ] Verify Hermes cleanup intent classification with the intended ACP model.
  The session model classifies the latest genuine user instruction before a
  forced `manage_context` choice: explicit `defer` or `restore` suppresses both
  the trailing reminder and forced tool choice, while ambiguity, timeout/failure,
  invalid output, missing trusted input, list/restore activity, or a host-specified
  tool choice leaves only the advisory note. Verify both user control and automatic cleanup.

```sh
git fetch origin main
RELEASE_SHA="$(git rev-parse origin/main)"
test "${#RELEASE_SHA}" -eq 40
git switch --detach "$RELEASE_SHA"
git status --short
RELEASE_DIR="/manage-context-release-$RELEASE_SHA"
mkdir -p "$RELEASE_DIR"
```

Confirm this SHA contains all reviewed release-prep changes and no secrets.
Use that same SHA for source review and the Hermes catalog pin. Do not reuse
the pre-preparation `da8fd46` pin.

## 2. Build, test and inspect artifacts

```sh
(cd packages/omp && bun install && npm run typecheck && npm test)
(cd paseo-plugin && npm ci && npm run typecheck && npm run build && npm test)
(cd packages/core && npm test && bun run test:bun)
uv run python tools/sync_hermes_vendor.py --check
uv run pytest
PYTHONPATH=src uv run python tools/core_conformance.py
uv build --out-dir "$RELEASE_DIR/python"
(cd packages/omp && npm pack --dry-run && npm pack --pack-destination "$RELEASE_DIR")
(cd paseo-plugin && npm pack --dry-run --ignore-scripts && npm pack --ignore-scripts --pack-destination "$RELEASE_DIR")
git diff --check
git status --short
hermes plugins validate --install-deps "$PWD/hermes-plugin"
```

- [ ] Investigate any generated-source drift; do not publish stale workers.
- [ ] Inspect both npm tarballs: LICENSE, manifest/entrypoints, bundled OMP
  `dist/extension.js` + `dist/worker.js`, Paseo `server/worker-source.ts` and
  `npm-shrinkwrap.json`, imported local runtime files; no node_modules, scratch,
  credentials or bytecode.
- [ ] Keep `@session-navigation/core` private/bundled; do not publish it.
- [ ] Verify source/vendor parity and fresh wheel plugin-root/engine/adapter
  imports in an isolated venv. The Python suite includes that packaging smoke.
- [ ] Validate `hermes-plugin/` from a clean clone/archive of the committed SHA,
  not a worktree with build outputs. The catalog entry must retain
  `subdir: hermes-plugin`. Confirm the local Git subdirectory installation loads
  all five tools, two hooks and both middleware callbacks in an isolated home.
- [ ] Confirm `hermes plugins validate --install-deps` reports zero runtime
  private-import/attribute warnings on `hermes-plugin/`; safe scanner output and
  clean validation do not guarantee safe middleware coexistence.
- [ ] Use a clean host profile to load the OMP tarball via Bun in its plugin
  dependency directory; OMP 18.18.3 does not install local tarballs directly.
- [ ] Confirm post-publication installation and a running Paseo plugin on a
  disposable daemon; full Node 22.13 daemon/UI acceptance remains unverified.

## 3. Publish npm packages — explicit publisher action

Publish the exact inspected tarballs, not a second uninspected build:

```sh
npm publish "$RELEASE_DIR/pureliterature-manage-context-omp-0.1.1.tgz" --access public
npm publish "$RELEASE_DIR/pureliterature-session-navigation-paseo-0.1.0.tgz" --access public
npm view @pureliterature/manage-context-omp@0.1.1 dist.integrity
npm view @pureliterature/session-navigation-paseo@0.1.0 dist.integrity
omp plugin install @pureliterature/manage-context-omp@0.1.1
```

Restart OMP and confirm `omp plugin list` and the five tools. In the disposable
Paseo daemon configuration set top-level `pluginsEnabled: true`, restart, then:

```sh
paseo plugin add npm:@pureliterature/session-navigation-paseo@0.1.0
paseo plugin ls
```

Require `running` with no error, and verify Explorer, Hide/Summarize/Unhide and
original restoration. A package that merely installs is not UI acceptance.

## 4. Update the existing Paseo listing — manual review

After owner approval and merge, follow the [listing update guide](paseo-submission.md).
Once the new pin is approved by the registry:

```sh
paseo plugin add pureliture/session-navigation
paseo plugin ls
```

## 5. Hermes catalog entry — merged; SHA-bump updates only

The catalog entry already merged upstream (NousResearch/hermes-agent
PR #161061, 2026-12-11, pinned source SHA in
`docs/release/hermes-catalog.yaml`). For a future pin bump, from your
writable fork checkout of `NousResearch/hermes-agent`, with this
release checkout's path exported, prepare only the catalog file:

```sh
SESSION_NAVIGATION_REPO=/absolute/path/to/session-navigation
RELEASE_SHA="$(git -C "$SESSION_NAVIGATION_REPO" rev-parse HEAD)"
test "${#RELEASE_SHA}" -eq 40
git switch -c bump-session-navigation-pin
sed "s/3355b1fa681b1229090a48b5a2721b5edf597ee3/$RELEASE_SHA/g" \
  "$SESSION_NAVIGATION_REPO/docs/release/hermes-catalog.yaml" \
  > plugin-catalog/session-navigation.yaml
hermes plugins validate --install-deps "$SESSION_NAVIGATION_REPO/hermes-plugin"
git diff --check
git add plugin-catalog/session-navigation.yaml
git commit -m "Bump session-navigation catalog pin"
git push -u origin bump-session-navigation-pin
gh pr create --repo NousResearch/hermes-agent --title "Bump session-navigation catalog pin" \
  --body-file "$SESSION_NAVIGATION_REPO/docs/release/hermes-pr-body.md"
```

Attach exact-SHA subdirectory validation and isolated install/load evidence,
confirm zero runtime private-import/attribute warnings on `hermes-plugin/`, and
note that competing `llm_request` middleware coexistence is unobserved/unguaranteed
and `next ≈` token footer deltas are local rough approximations. The catalog
disables inline README rendering because its runtime-only subdirectory has no
README; `docs_url` links the repository's installation guide. Wait for CI and
maintainer review; never self-mark the entry verified/official.

After the catalog bump merges, in the intended profile (catalog key
`session-navigation`; manifest ID `manage-context`):

```sh
hermes plugins install session-navigation
hermes plugins enable manage-context
hermes config set plugins.entries.manage-context.settings.enabled true
```

Fully restart Hermes and its gateway. Future updates need another reviewed
40-character SHA-bump PR and `hermes plugins update session-navigation`.

No PyPI publication or separate core publication is required for these channels.
Keep any API keys, npm credentials and private raw evaluation artifacts out of
the source tree and release archives.
