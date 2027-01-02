# Rehearsing a published Mimikit upgrade

Open a PR into `release/**` with a title starting with `[upgrade]` for the rehearsal alone, or `[validate] [packages]` for all seven staging jobs. **Validate candidate → upgrade** runs on open, reopen and subsequent pushes. Editing a title alone doesn't trigger it. Manual runs can select **upgrade** or **legacy**. Legacy selects the 1.0.0 migration case.

| Target branch | Published Windows installer | Source → target schema | Automatic migration copy |
| --- | --- | --- | --- |
| release/1.2.2 | [1.2.1](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.2.1) | 12 → 12 | None |
| release/1.2.2, direct upgrade | [1.2.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.2.0) | 12 → 12 | None |
| release/1.2.2, manual legacy run | [1.0.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.0) | 9 → 12 | Required |
| release/1.2.1 | [1.2.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.2.0) | 12 → 12 | None |
| release/1.2.1, direct upgrade | [1.1.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.1.0) | 11 → 12 | Required |
| release/1.2.1, manual legacy run | [1.0.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.0) | 9 → 12 | Required |
| release/1.2.0 | [1.1.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.1.0) | 11 → 12 | Required |
| release/1.2.0, direct upgrade | [1.0.3](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.3) | 10 → 12 | Required |
| release/1.2.0, manual legacy run | [1.0.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.0) | 9 → 12 | Required |
| release/1.1.0 | [1.0.3](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.3) | 10 → 11 | Required |
| release/1.1.0, direct upgrade | [1.0.2](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.2) | 10 → 11 | Required |
| release/1.1.0, manual legacy run | [1.0.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.0) | 9 → 11 | Required |
| release/1.0.3 | [1.0.2](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.2) | 10 → 10 | None |
| release/1.0.3, direct upgrade | [1.0.1](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.1) | 10 → 10 | None |
| release/1.0.2 | [1.0.1](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.1) | 10 → 10 | None |
| release/1.0.1 | [1.0.0](https://github.com/sanchezrobertodev/mimikit/releases/tag/v1.0.0) | 9 → 10 | Required |

For branches with a direct upgrade in the table, the upgrade job runs twice against one optimized candidate. The second step uses a separate standard Windows account, working directory and WebView profile. Each step verifies its own published installer and compares hashes within that profile. Both must pass. Manual legacy runs retain the separate schema 9 migration check.

The Windows job keeps screenshots of the generated library at warmup, upgrade, restore and each [library walkthrough](../scripts/validate-upgrade.journey.mjs) step for 14 days. A failed step also attempts to capture the window. Each profile has its own folder in `windows-upgrade-screenshots`. Capture runs outside timed samples. The [published 1.1.0 build](https://github.com/sanchezrobertodev/mimikit/commit/08e609b0cb54c1dbf536cb62f0d8cfb46b8466e8) uses schema 11. Its [final check](https://github.com/sanchezrobertodev/mimikit/actions/runs/52622771616/job/162841258712) reached the grid at a median 645.5 ms on the 1.0.3 profile. First selection took 13.3 ms. Compare both builds within each new job because runners vary.

The release branch determines the target before the version bump. Other manual refs and synthetic installer tests use the checked-out app version. Add a reviewed entry in [upgrade-baselines.mjs](../scripts/upgrade-baselines.mjs) only after verifying the previous public installer and both schemas. Unknown targets stop the test.

**Use a disposable GitHub-hosted Windows runner only.** The installer uses the real application ID. The [launcher](../scripts/validate-upgrade.ps1) creates a temporary standard user because [WebView2 ignores per-process test settings for elevated apps](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security). The script refuses existing profiles and opens a local WebView2 debugging endpoint for each test process. No release credentials are needed. Keep the usual `[validate] [packages]` checks for the staged builds on all three platforms.

## What must survive

1. Check the published x64 installer's SHA-256 against the pin before running it. The released app indexes 2,000 files including the Harbor model, material and texture, a sprite, and 499 sets of image, model, text and JSON files. The first set replaces its JSON file with a generated `tiles.zip` containing `tile.png` and `README.md`.
2. Save the Harbor pack and reviewed license, a 4 × 4 sprite grid at 12 fps, a favorite, tag, note, rating, project and shortlist. Export the model with credits and check all three receipts against the source and destination. Save a library backup with the released app.
3. After closing the released app, set its database and sidecars aside. Open a **copy** of the backup with the optimized candidate. Check the schema and backup expectations above. For a migration, verify that `before-upgrade-*.db` retains the old schema and original records. Keep this recovery copy if rolling back. Never point an older app at the migrated database.
4. Restart, change the note and stage another copy of the original backup as `restore.db`. On the next launch, verify that the edit is gone and that `before-restore-*.db` preserves it. This exercises startup recovery directly. The file picker and in-app restart control are outside this check.

After upgrade and restore, the candidate previews the image and reads the Markdown document in the original ZIP. The ZIP remains one physical asset. The walkthrough also checks folder styling and navigation, extension filters, layouts and saved views across a restart. These checks run outside the measured intervals.

At upgrade, restart and restore the job checks SQLite integrity, foreign keys, a digest of stable asset fields and associated metadata, and separate SHA-256 manifests of relative paths and file contents for both folders. The original backup must remain byte-identical. Cache entries and scan counters can change. Compare digests **within** a run because absolute paths, receipt dates and generated IDs can differ between runs.

For 1.2.2, the Windows package job checks that the default Ctrl+Shift+M shortcut is available before launch, registered while the NSIS app runs and available after the process exits. A second launch must exit while the first instance stays alive. The separate signed update test hides and restores the installed app before starting the update.

## Reading the timings

Use the Actions summary for OS, sample size, hashes and median / nearest-rank p95 in milliseconds. Link it in the PR. The job uses the same machine and files, first the installed release and then the optimized build. It excludes a baseline warmup and reports the first migration launch separately. Each series contains ten fresh processes. Filesystem and WebView caches can stay warm.

| Measurement | Start | End |
| --- | --- | --- |
| Cold process launch | Immediately before spawning Mimikit | The harness can reach the first library card, including WebView connection overhead |
| First selection | Click on the first card | The card reports `aria-selected="true"` |
| Rescan | An explicit request after draining any startup scan | The completion event reports all 2,000 files |

With ten samples p95 is the slowest observation. Investigate large differences with a repeat run before drawing conclusions. These measurements cover a small synthetic library on one Windows host. They do not establish a performance budget for other hardware or platforms.

## Installer warnings and future signing options

Mimikit verifies signed update artifacts with its embedded public key. An OS checks the publisher of a downloaded installer independently.

- **Windows.** The 1.0.0 NSIS installer has no Authenticode signature. Windows can show an unknown publisher or a SmartScreen warning. A future release could timestamp and sign both the executable and the final installer with [Azure Artifact Signing or a public code-signing certificate](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options). Verify both signatures on a fresh machine. [SmartScreen reputation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation) can still trigger a warning on a newly signed download.
- **macOS.** The release workflow uses ad hoc signing (`APPLE_SIGNING_IDENTITY=-`). [Gatekeeper](https://support.apple.com/en-us/102445) can block a downloaded app because the developer cannot be verified. For direct distribution, evaluate a Developer ID Application certificate, hardened runtime, secure timestamps, [Apple notarization and ticket stapling](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution). Verify the downloaded disk image and app on a clean Mac and repeat the [ONNX Runtime compatibility check](releasing.md) before changing the signing configuration.

Keep OS signing in a separate release change. Finish signing and stapling before generating updater signatures over the final bytes. Test downloads under normal OS protections. Stop on unexpected publisher or integrity errors.
