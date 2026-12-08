# Update the published Paseo listing

The [current listing](https://paseo.sh/plugins/pureliture/session-navigation) already exists. Merging the repository PR does not change what Paseo installs or what the marketplace shows. Do not submit or publish this change until the owner approves the release.

1. After merge, use the complete reviewed Git SHA and the `paseo-plugin/` subdirectory as the source. Preserve the registry slug `pureliture/session-navigation`, internal plugin ID `paseo-plugin`, and existing categories (Workspaces, Utils).
2. Follow the [registry's Git update procedure](https://github.com/getpaseo/plugins#submit-a-plugin): submit the pinned update using the [official form](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml), or propose a new pin in the existing registry record. There is no npm publication requirement for this Git listing.
3. Ask the reviewer to replace any existing listing description and gallery overrides with the package description and manifest media order. The first image should be `assets/failed-test-preview.png`, not an icon. The English and Korean overviews ship with the plugin. The registry decides which locale it serves.
4. After registry approval, check the public page and install the registry slug in a fresh daemon. On web, open a sample chat and confirm that selecting a test result and opening **Preview** works without an adapter. Do not count this smoke test toward the first-user study.

Before release, inspect the package with `npm pack --dry-run --ignore-scripts` from `paseo-plugin/`, and confirm that the manifest, both overviews, and all listed media ship together. If the reviewer needs public media URLs, use full-commit URLs for the assets and check that they return HTTP 200 with the correct image or video type. See the [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing#icons-and-screenshots).
