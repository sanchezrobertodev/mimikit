# Project workflow validation

Run this check from the repository root on Windows, macOS and Linux. It is part of `make check` and uses a temporary SQLite database and temporary files. It does not open a desktop window, touch an installed library or require signing keys.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml db::workflow::legacy_pack_to_two_projects_survives_restore_and_offline_source -- --exact
```

Confirm that one test ran. The fixture starts with the unversioned v0.16.0 tables. It upgrades the library, scans the source folder, records pack attribution and exports the same OBJ with its material and texture to two projects. It reconnects one moved project, edits its exported model, saves a backup, changes the library, takes the source offline and restores the backup. The test checks the retained metadata, license, shortlists, receipts and both copies. Only the edited copy should differ from its original export.

## Automated desktop checks

Every `[validate] [packages]` staging PR into a release branch schedules seven jobs. Three validate the desktop, three check packages and one runs the [published Windows upgrade rehearsal](upgrade-validation.md). The updater tests below build both installers from the checkout, so they cannot catch every difference in a released library.

Open a PR into a `release/**` branch with a title starting with `[validate]` to run **Validate candidate** on Windows, macOS and Ubuntu. Updates to the branch rerun the checks. The workflow also supports manual runs once available on the default branch. It uses read-only repository permissions, disposable signing keys and no release credentials.

For a local run, use a disposable desktop account. Run `npm ci`, `npm run build` and `node scripts/validate-desktop.mjs` from the repository root. On headless Linux use `xvfb-run -a dbus-run-session -- node scripts/validate-desktop.mjs` for the last step. The script rebuilds the debug binary with a unique app identifier and a temporary loopback URL. It leaves the test profile and fixture for inspection. Rebuild normally before using the debug binary again.

The check selects a card, exports a model to two projects and verifies the files byte for byte. It exercises focus in Projects and Credits with the high contrast theme and the reduced-motion CSS rule active. It cancels a 192 MiB copy after data reaches disk and retries the same preview. After an offline restore it reconnects a moved project, compares both copies, loads both models with the viewer's loader, checks texture dimensions and duplicate protection, then reconnects the source.

## Windows tray recovery

The desktop fixture retries a canceled copy and stops and rescans a second folder while hidden. Relaunching must show the existing window. With WebGL available, it also checks the remembered close preference, scene disposal and paused animation on return. The offline backup run checks keyboard cancellation and a clean exit. The installed Windows test hides and restores the first build before checking the signed update and the saved note.

Before promotion, repeat these checks with the packaged app on a disposable Windows account.

1. Use the keyboard to cancel closing, then remember **Minimize to tray**. Restart and close again. Check the prompt, menu and focus at 100% and 150% scaling.
2. Try the tray icon, **Show Mimikit**, the global shortcut and a second launch. Each should bring back one window with the same selection. Check a conflicting shortcut, then disable it and repeat the second launch.
3. With Mimikit hidden, restart Explorer in the disposable session. Check that the icon returns. Verify recovery by relaunching even if it does not.
4. Disconnect a test drive. Restore the window, confirm the folder is offline and reconnect. Check its notes and file counts. Verify a backup restore separately.
5. Choose **Quit Mimikit** from the tray. Verify the icon disappears, the shortcut becomes available and the app and its WebView2 children exit.

For resource comparisons, use the same generated library, refresh mode and display size on both builds. Measure the grid, a rotating textured model, then the hidden window after 60 seconds. Separate private committed bytes from the private working set. Track CPU time by process with one logical core as 100%. Repeat 20 times and record both the native restore notification and the first usable preview. Keep the measurement loop outside the WebView so it can go idle.

## Installed updates on disposable runners

The workflow runs `scripts/validate-install.mjs` only on GitHub-hosted runners. It builds this revision twice, once with the previous version from the [baseline map](../scripts/upgrade-baselines.mjs) and once with the candidate version from `tauri.conf.json`. Test builds use an isolated application ID, a local feed, a temporary frontend probe and a fresh signing key. They are never uploaded.

The runner installs the NSIS package, copies the app from its DMG or launches the AppImage. The Debian package is installed separately to check that updates remain with the package manager. The other packages must reject an invalid download and accept the signed bundle on retry. The restarted application must show the newer version, retain a test note and report that it is current.

These checks use debug packages and the runner's native architecture. Before publishing, verify the final release artifacts, production feed entries and signing identity separately. Also check native input, rendering and OS accessibility settings on physical displays.

### Update discovery

Run `node --experimental-strip-types src/appUpdate.test.ts` for scheduling, opt-out, cached offers, handoff, consent and retry. The tests use the JS updater with simulated native commands. The installed checks above still cover the signed upgrade.

Use a disposable profile and a controlled feed for the desktop cases. Enable [local timings](#large-library-maintenance-baseline) before loading the app. Compare `mimikit.update.request` (feed lookup including native IPC and decoding) with `mimikit.update.manual` (manual action through the next rendered result) and `mimikit.update.background` (quiet check). Count feed requests separately from downloads. A manual action joining a quiet check should have two action measurements and only one request. Repeat at idle and while a rescan is reporting progress, recording scan completion separately.

1. Check before the four-second launch timer fires and again during a slow quiet check. Verify one request per scenario, including repeated clicks. A failed quiet check stays silent unless the dialog is open.
2. Return a newer release, choose Later and relaunch. Check that the [cached version](update-checks/cached.webp) is labeled and has no install action until a [fresh offer](update-checks/offer.webp) arrives. A current feed clears the old offer. A successful check within six hours defers automatic work, while a manual check always refreshes.
3. Disconnect the feed, send malformed JSON and delay a response beyond eight seconds. Verify [retry](update-checks/offline.webp) works and a failure never advances the success time. Disable automatic checks and verify no scheduled request occurs.
4. Delay an invalid installer by more than eight seconds and confirm it reaches signature verification. With the locked updater 2.14.0, discovery sets the request timeout and the returned update has no download timeout. Recheck this behavior when upgrading the plugin.

## Optimized package checks

Start the PR title with `[validate] [packages]` or enable the manual **packages** input. This adds fresh hosted runners that build the release profile with the normal frontend, application ID and update endpoint. They disable updater artifact generation and have no release key. The macOS build uses the same ad hoc signing as the release workflow.

Each runner prepares a disposable library. The installed NSIS executable, the Debian executable, the AppImage and each architecture of the universal app copied from its DMG must index a new read-only PNG. The macOS runner checks the bundle signature and both architectures with `lipo`, then launches the Intel slice under Rosetta. A successful scan tests native startup. It cannot confirm physical display rendering, keyboard input or behavior on Intel hardware.

## Desktop checks

Use a disposable profile on each platform. Record the commit, OS, architecture and result. Keep test folders outside your normal library.

1. Follow the [workspace guide](project-workspaces.md) with two same-named textures in different folders. Open the exported models with the source folder disconnected. Confirm both textures load and the credits list the intended files.
2. Edit only one project's copy. Move that project, reconnect it and compare both copies. Confirm the edit survives. Keep a known referenced asset inside the project and verify duplicate cleanup is blocked.
3. Save a backup, change a note and restore the backup with the source offline. Verify the old note and receipt history return. Reconnect the source and verify comparisons again.
4. Exercise cancellation during a large copy, retry, and check for partial files. Check focus order, Escape, reduced motion and high contrast in the project and credits dialogs.

## Performance evidence

Run `node --experimental-strip-types scripts/bench-library.mjs` and repeat with `--stress` for the 500,000-asset fixture. Record the median, p95 and process peak memory for the same hardware and build. These fixtures measure in-memory filtering, sorting and smart collection evaluation.

For storage measurements, set `BENCH_DIR` to a disposable fixture and run `cargo test --release --manifest-path src-tauri/Cargo.toml scan_bench -- --ignored --nocapture`. Record cold scan, first batch and rescan separately. Measure time to the first usable grid in the desktop app. First batch timing excludes rendering and interaction.

### Initial Windows measurements

One local run of `scripts/bench-library.mjs` on Windows x64 with Node 24.14.0, using the 0.20.0 code and 20 samples after warmup. Timing columns give median / p95 in milliseconds. Peak memory is the Node process high-water mark. The stress run used a fresh process.

| Assets | Name sort | Filter | 20 smart collections | Peak memory |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 18.1 / 23.1 | 0.8 / 1.2 | 11.1 / 13.0 | 99 MiB |
| 100,000 | 276.0 / 441.3 | 9.4 / 10.6 | 156.2 / 178.1 | 270 MiB |
| 500,000 | 2,307.1 / 3,008.6 | 31.3 / 39.1 | 678.4 / 862.8 | 572 MiB |

### Name sorting on Windows

Use the same copy of `scripts/bench-library.mjs` on both revisions. Run once with no flags for numbered files, once with `--mixed` for eight filename prefixes, and once with `--stress` for the large sequence. A fresh sort gets a new array of the same assets. A repeat uses the original array. Each sample checks every result against a stable numeric `Intl.Collator` sort outside the timed section.

Windows x64, Ryzen 7 9800X3D, Node 24.14.0. The baseline is `a4e5d8f`. Each time is median / p95 in milliseconds over 20 samples after warmup. Peak RSS covers the entire Node process, including fixture generation, reference sorting and garbage awaiting collection.

| Files | Fresh before | Fresh after | Repeat before | Repeat after | Peak MiB before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10k numbered | 17.1 / 19.3 | 5.4 / 6.9 | 17.2 / 19.0 | 0.6 / 0.8 | 99 → 101 |
| 100k numbered | 285.8 / 421.8 | 67.1 / 86.6 | 277.9 / 440.2 | 9.6 / 15.7 | 289 → 308 |
| 10k mixed | 22.8 / 27.1 | 19.6 / 23.7 | 21.7 / 22.9 | 0.8 / 1.1 | 99 → 99 |
| 100k mixed | 267.1 / 437.0 | 389.2 / 530.0 | 281.1 / 423.9 | 8.4 / 10.1 | 289 → 300 |
| 500k numbered | 2,150.7 / 2,749.4 | 809.0 / 1,026.7 | 2,777.3 / 3,208.0 | 65.9 / 75.3 | 507 → 739 |

Fresh mixed results varied between runs. To check the 100k slowdown, I alternated the two revisions in one process, reversing their order each round for 20 rounds. Median fresh times were 461.9 ms before and 399.6 ms after. Repeats were 457.4 ms before and 11.6 ms after. The reliable improvement for mixed names is on repeats.

Numbered sequences can use numeric keys when every adjacent pair passes the same locale and tie checks. The library retains one name reference and up to two indexes per asset. In a separate 500k run with both directions sorted and garbage collection forced, live JS heap was 183 MiB before and 194 MiB after. Peak usage during repeated full rebuilds remains a concern for large libraries.

#### Desktop spot check

In an isolated Windows WebView2 profile, load 100,000 offline PNG records across 50 folders. Open Library and choose All together. Toggle Name descending, return to ascending, select Images and return to All. Repeat this cycle three times. Check that the first items are `sprite_99999.png` and `sprite_0.png` respectively. Both filters show all files.

With the production frontend and CPU profiling on, the median of six direction changes fell from 298.2 to 29.5 ms. The median of six chip changes fell from 329.3 to 15.9 ms. Timings span the click through the second animation frame. Searching for `sprite_134` returned 111 matches starting with `sprite_134.png`, `sprite_1340.png` and `sprite_1341.png`. These measurements exclude scan time and thumbnail generation.

### Memory during library updates

Use the updated `scripts/bench-library.mjs` on both revisions. Run each command in a separate Node process. The earlier fresh-array test kept filenames in the same positions. A new array alone no longer forces a rebuild.

```sh
node --experimental-strip-types scripts/bench-library.mjs --stress
node --experimental-strip-types scripts/bench-library.mjs --stress --refresh
node --experimental-strip-types scripts/bench-library.mjs --mixed --refresh
```

The default rebuild swaps two entries between samples. With `--refresh`, a rating change replaces a row and the array while every filename stays in place. Both paths check the identity and order of every returned row. A repeat sorts the same input again.

These Windows x64 measurements compare the merged sorting PR (`97b2768`) against the new code on Node 24.14.0. Peak RSS includes the entire Node run, including filtering and 20 smart collections. The two 500k fixtures use numbered files.

| Workload | Peak MiB before | Peak MiB after |
| --- | ---: | ---: |
| 500k reordered | 740 | 592 |
| 500k metadata refresh | 736 | 534 |
| 100k mixed metadata refresh | 304 | 276 |

I also alternated revisions in one process, reversing which ran first each round. Each round changed the position of two files, sorted that array a second time, then replaced one row without changing its name. The table shows median / p95 in milliseconds for 20 rounds after warmup on 500,000 files. Timing varies with system load.

| Action | Before | After |
| --- | ---: | ---: |
| Rebuild after reordering | 460.8 / 498.4 | 480.7 / 535.9 |
| Repeat on the same array | 48.4 / 62.8 | 37.8 / 45.5 |
| Replace one row after a rating change | 482.0 / 571.9 | 35.1 / 44.4 |

Reusing the buffers reduced peak memory. A full reorder still requires sorting and took about 4% longer in this comparison.

### Storage and first interaction

Run the following ignored test explicitly to create 10,000 temporary 16×16 PNGs in 20 folders. It measures 20 fresh databases, each followed by an unchanged rescan. Files are reused, so the filesystem cache may be warm. Generating files and opening the database are outside the timed section.

```sh
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib scan::bench::scan_fixture_bench -- --exact --ignored --nocapture
```

| Windows x64, release build | Median | p95 |
| --- | ---: | ---: |
| First committed assets | 39.8 ms | 54.2 ms |
| Full initial scan | 1,716 ms | 1,946 ms |
| Unchanged rescan | 174 ms | 218 ms |

The first commit is the first callback with changed IDs. It excludes IPC and rendering. To measure the grid separately, use the offline 100k profile above and set Library as the start view, with ungrouped cards. In WebView2, alternate production frontend builds on the same debug Tauri host. After one warmup per build, time ten page reloads per build from navigation to the frame after the first visible card, then Ctrl-click the card and wait for its selected state.

The median time to a visible grid was 2,795 ms before and 2,770 ms after. First selection took 2,806 ms and 2,783 ms from navigation respectively. The difference is small compared with run-to-run variation. WebView2 resource timing for the `list_assets` request alone had a median duration of 2,079 ms after the change. Profile that request on a release build before drawing conclusions about installed app startup. These reloads exclude process launch, disk scans and thumbnail decoding.

### Library request and selection in release mode

Compare the baseline (`a575173`) and candidate on the same 100k offline library. Use an isolated application identifier, an optimized Tauri host (`cargo build --release`) and the corresponding production frontend for each revision. For this Windows x64 check, WebView2 loaded the frontend over loopback with HTTP caching disabled. Both builds used the same synthetic paths and database.

Run two batches of ten grid reloads per build. Start with the baseline, run the candidate twice, then finish with the baseline. Discard one warmup at the start of each batch. Read the duration of `list_assets` from WebView2 resource timing. Time the grid and successful selection from navigation, so both include the library request. These figures exclude process launch, filesystem scans and thumbnail decoding. The earlier debug host measurements are a separate baseline.

| Measurement | Before, median / p95 (ms) | After, median / p95 (ms) |
| --- | ---: | ---: |
| Library request | 347.6 / 498.5 | 240.1 / 283.2 |
| Visible grid | 759.4 / 996.5 | 539.6 / 640.3 |
| First selected card | 774.3 / 1015.0 | 556.5 / 648.9 |

The JSON response for this fixture went from 46.4 to 26.9 MB. The new response keeps the same sequence number and sends rows in a fixed field order. The frontend restores named assets before applying later deltas. The [shared fixture](../src/lib/asset-snapshot.test.json) checks the Rust encoder and TypeScript decoder together. Keep both in sync if adding an asset field.

## Large-library maintenance baseline

Use the same [fixture](../src-tauri/src/performance.rs) on both revisions. For a release without the harness, copy only the test module and its `#[cfg(test)] mod performance;` declaration into a disposable checkout. Build each optimized library test executable and save its path. Use separate target directories to avoid replacing the first executable.

```sh
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib --no-run
pwsh -File scripts/bench-snapshot.ps1 -Baseline <first-test-executable> -Candidate <second-test-executable>
```

Omit `-Candidate` to establish a single baseline. The runner alternates AB and BA for ten fresh processes per build. Save the JSON lines and summary with the PR. The database is generated from sequential IDs at scale 1,000. Two roots contain 215,000 and 28,000 live assets. The second also contains 137,000 missing records, one rated. Cached hashes model one 5,000-member group and 5,000 distinct contents of equal size. The test requires exact group membership, no hashing and no writes during reads. The smaller contract runs in ordinary tests. Keep separate scan tests for metadata preservation, ignored folders, unavailable roots and unreadable subtrees.

The test reopens a newly populated database. It measures queries including row conversion, JSON encoding, payload sizes and the main database file. Peak working set includes fixture generation and is sampled every 50 ms. The test has no competing writers, file traversal, thumbnails or WebView. Use the mixed-file scan fixtures above for storage and the separate 2,000-file rehearsal for installer compatibility.

### Local app timings

Use a disposable profile with generated files. Set `MIMIKIT_PERF_LOG` to a new local file path for one launch. Existing files are never overwritten. Clear the variable afterwards. The native file reports microseconds and counts. Read events separate time waiting for the database mutex from SQL and row conversion. Other events cover app entry to setup completion, directory checks, snapshot encoding, scan completion and duplicate queue and hashing work. A read counts one request. Encoding, scan and hashing count records.

In the test WebView set `localStorage.setItem("mimikit.perf", "1")` and reload. Read `performance.getEntriesByType("measure").filter(m => m.name.startsWith("mimikit."))` for durations in milliseconds. Remove the key and reload to disable. Request times include IPC and response decoding. Unpacking is separate. Grid timing starts at navigation. Selection requires a clicked card to become selected. Grid and update timings allow a frame after the DOM or state change. Use the external launcher for full process time. The hosted rehearsal checks both probes on restore, outside the timed samples.

### Before and after report

For the two-stage library load, use the [saved-page checks and Windows results](cached-startup/README.md).
For opt-in Resume, follow the [workspace, keyboard and view cache checks](session-restore/README.md).
For thumbnail reuse, see the [mixed preview fixture and Windows timings](preview-cache/README.md).
For storage controls, see the [cleanup walkthrough, recovery tests and Windows evidence](storage-controls/README.md).

Record revisions, OS, storage, build flags and fixture scale. For each metric give median and nearest-rank p95 (slowest of ten), plus the raw samples. Separate migration and empty-cache launches from warm reopens. Alternate build order on one machine. Include peak memory, disk use, response bytes, changed rows, lock waits, time to usable grid and time until reconciliation finishes. Mark unmeasured fields explicitly. Exercise manual updates with and without a scan. Keep only generated data, event names, counts and durations. Exclude personal files, paths, profiles and backups.

### Background scans and watcher events

See [incremental refresh](incremental-scan/README.md) for the mode checks, database write benchmark and watcher backlog tests.

Use a disposable profile with [local timings](#local-app-timings). The native log separates `watch.start` (recursive watcher registration) from `scan` (traversal, reconciliation and metadata). Time the entire group from the first import request to the final scan completion as well. Summing individual durations overcounts overlapping work.

1. Leave one selectable file in the library. Start three imports together on one volume, for example folders with 9,000, 3,000 and 3,000 small files. Select the existing file and check for updates during the first scan. Record selection and update times, native peak memory, query lock waits, scan completion and the number of duplicate passes. Ordinary additions should leave notes, collections and the missing count alone.
2. Select a queued folder or request a rescan. The current folder finishes first. Explicit requests and the visible folder take priority over queued startup work. A different volume can proceed while the first is busy. The scheduler tests simulate a stalled volume and verify that queued work drains.
3. During a rescan use [Stop scanning](background-scans/stop.webp) in the folder row. Committed batches remain visible. An interrupted traversal must never sweep unvisited rows or authorize missing-file cleanup. Rescan to completion and compare the final membership with the source. A blocking operating-system call may finish before the worker observes cancellation.
4. With the app closed, move a 6,000-file subfolder outside the generated root and leave some files behind. Reopen, compare time to usable grid with time to reconciliation and check the missing count. Move the subfolder back. Verify automatic reconnection only for unambiguous matches. Check repeated sizes, identical timestamps and conflicting hashes.
5. Add a file under a root while its startup scan is reporting progress. Without another manual scan, confirm that the row appears once. A queued watcher overflow needs a follow-up scan. Verify an unchanged rescan skips duplicate work and that a gap in delta sequence numbers still requests a full snapshot.

Before staging, repeat the selection test with optimized builds. Also alternate between two cards on a warm grid during rescans with Updates closed. The Windows debug host showed a higher median time to selection in both scenarios. Record the median and p95 separately for each scenario and investigate any persistent regression before publication.

### Duplicate checks

Run the [query comparison](../src-tauri/src/performance/plans.rs) with the bundled SQLite library.

```sh
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib performance::plans::duplicate_plans -- --exact --ignored --nocapture
```

The 10k and 100k fixtures scatter sizes across the table. The 380k fixture has few size collisions and a partially populated root. Compare the original size query, sequential reads, grouping hashes directly and a temporary test database with a partial index. Check candidate IDs, group order and members against the original query. Each plan reports the median of five reads, with insert time and database size recorded separately. The selected implementation also materializes paths and parses member IDs.

In the ten-process snapshot report, `first_check_ms` starts with an empty group cache and warm SQLite pages. `repeat_check_ms` includes checking for changes and copying the cached groups. Both exclude IPC and rendering. The desktop check verifies an unchanged rescan produces no further duplicate request and that overlapping checks find the same project textures. Keep the independent file verification and project protection checks enabled.

The cache belongs to one running library. Closing the app discards the groups and temporary change table. The next launch can reuse persisted file hashes. No new persistent index or database migration is required.

A separate check compared the TypeScript decoder's output to all 100,000 original Rust records. An optimized Rust probe timed a single-ID query with the database already open. The original query took 6–10 ms per lookup. Removing the optional `OR` predicate let SQLite use the primary key and reduced the median to 0.009 ms. This affects individual asset requests and small batches, including thumbnail requests. It excludes generating thumbnails.

A release build alone does not exercise these workflows. Keep platform results and unresolved data-loss, overwrite or recovery issues visible in the candidate review.

### Missing files

Use a disposable profile and generated files. Open **Missing files** from the expanded sidebar or **Settings → Backups and storage**. The example uses 57 missing records, including one rated item.

1. With local timings enabled, check that the closed dialog makes zero `mimikit.missing.request` calls. The sidebar requests a count. Open the dialog. Verify [the first page](missing-files/before.webp) has 50 records, then go forward and back. Test root, path and protection filters and check that changing the filter clears the selection.
2. Use **Select all matching** across both pages. Review [the preview](missing-files/preview.webp) and press Escape. Confirm no change. Repeat and forget the eligible 56. Verify [the protected record remains](missing-files/after.webp), then relink it to an unedited file. Check the rating and file contents.
3. To undo the cleanup, open **Settings → Backups and storage**, restore the reported `before-cleanup-*.db` and restart. Restoring replaces the entire library with the saved snapshot. Later edits are outside that snapshot. Source files stay on disk throughout.

Run the large generated case once per fresh process. It measures the first count, repeated count, preview, and verified backup plus atomic deletion. It then restores all 137,000 missing records and checks the source digest. The fixture shares one absent parent directory. Expect more filesystem probes if the missing paths are scattered across existing directories or on slow drives.

```sh
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib large_missing_cleanup -- --ignored --nocapture
```

The ordinary maintenance tests exercise failed verification, cancellation, changed selections, unavailable roots, incomplete scans, protected relationships, files returning during deletion and simulated write failure. Never use a personal library to exercise these cases.
