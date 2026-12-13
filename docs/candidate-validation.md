# Project workflow validation

Run this check from the repository root on Windows, macOS and Linux. It is part of `make check` and uses a temporary SQLite database and temporary files. It does not open a desktop window, touch an installed library or require signing keys.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml db::workflow::legacy_pack_to_two_projects_survives_restore_and_offline_source -- --exact
```

Confirm that one test ran. The fixture starts with the unversioned v0.16.0 tables. It upgrades the library, scans the source folder, records pack attribution and exports the same OBJ with its material and texture to two projects. It reconnects one moved project, edits its exported model, saves a backup, changes the library, takes the source offline and restores the backup. The test checks the retained metadata, license, shortlists, receipts and both copies. Only the edited copy should differ from its original export.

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

A release build alone does not exercise these workflows. Keep platform results and unresolved data-loss, overwrite or recovery issues visible in the candidate review.
