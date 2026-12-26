# Upgrading from Mimikit 1.0.0

Open a PR into `release/1.0.1` with a title starting with `[upgrade]`. **Validate candidate → upgrade** runs on open, reopen and subsequent pushes. Editing a title alone doesn't trigger it. Once this workflow reaches the default branch, a manual run with the **upgrade** option adds the rehearsal to the regular validation matrix.

**Use a disposable GitHub-hosted Windows runner only.** The installer uses the real application ID. The [launcher](../scripts/validate-upgrade.ps1) creates a temporary standard user because [WebView2 ignores per-process test settings for elevated apps](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security). The script refuses existing profiles and opens a local WebView2 debugging endpoint for each test process. No release credentials are needed. Keep the usual `[validate] [packages]` checks for the staged builds on all three platforms.

## What must survive

1. Check the SHA-256 of the [published x64 installer](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.0) against the pin in [validate-upgrade.mjs](../scripts/validate-upgrade.mjs) before running it. The released app indexes 2,000 files including the Harbor model, material and texture, a sprite, and 499 sets of image, model, text and JSON files.
2. Save the Harbor pack and reviewed license, a 4 × 4 sprite grid at 12 fps, a favorite, tag, note, rating, project and shortlist. Export the model with credits and check all three receipts against the source and destination. Save a library backup with the released app.
3. After closing 1.0.0, set its database and sidecars aside. Open a **copy** of the backup with the optimized candidate. Expect schema 9 to become 10 and the automatic `before-upgrade-*.db` to retain schema 9 and the original records. Keep this recovery copy if rolling back. Never point an older app at the migrated database.
4. Restart, change the note and stage another copy of the original backup as `restore.db`. On the next launch, verify that the edit is gone and that `before-restore-*.db` preserves it. This exercises startup recovery directly. The file picker and in-app restart control are outside this check.

At upgrade, restart and restore the job checks SQLite integrity, foreign keys, a digest of stable asset fields and associated metadata, and separate SHA-256 manifests of relative paths and file contents for both folders. The original backup must remain byte-identical. Cache entries and scan counters can change. Compare digests **within** a run because absolute paths, receipt dates and generated IDs can differ between runs.

## Reading the timings

Use the Actions summary for OS, sample size, hashes and median / nearest-rank p95 in milliseconds. Link it in the PR. The job uses the same machine and files, first the installed release and then the optimized build. It excludes a baseline warmup and reports the first migration launch separately. Each series contains ten fresh processes. Filesystem and WebView caches can stay warm.

| Measurement | Start | End |
| --- | --- | --- |
| Cold process launch | Immediately before spawning Mimikit | The harness can reach the first library card, including WebView connection overhead |
| First selection | Click on the first card | The card reports `aria-selected="true"` |
| Rescan | An explicit request after draining any startup scan | The completion event reports all 2,000 files |

With ten samples p95 is the slowest observation. Investigate large differences with a repeat run before drawing conclusions. These measurements cover a small synthetic library on one Windows host. They do not establish a performance budget for other hardware or platforms.

## Installer warnings and future signing options

The 1.0.1 patch keeps the current signing setup. Mimikit verifies signed update artifacts with its embedded public key. An OS checks the publisher of a downloaded installer independently.

- **Windows.** The 1.0.0 NSIS installer has no Authenticode signature. Windows can show an unknown publisher or a SmartScreen warning. A future release could timestamp and sign both the executable and the final installer with [Azure Artifact Signing or a public code-signing certificate](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options). Verify both signatures on a fresh machine. [SmartScreen reputation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation) can still trigger a warning on a newly signed download.
- **macOS.** The release workflow uses ad hoc signing (`APPLE_SIGNING_IDENTITY=-`). [Gatekeeper](https://support.apple.com/en-us/102445) can block a downloaded app because the developer cannot be verified. For direct distribution, evaluate a Developer ID Application certificate, hardened runtime, secure timestamps, [Apple notarization and ticket stapling](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution). Verify the downloaded disk image and app on a clean Mac and repeat the [ONNX Runtime compatibility check](releasing.md) before changing the signing configuration.

Keep OS signing in a separate release change. Finish signing and stapling before generating updater signatures over the final bytes. Test downloads under normal OS protections. Stop on unexpected publisher or integrity errors.
