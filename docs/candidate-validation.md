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

Name sorting took the most time at each size. Profile when the desktop app sorts large result sets before changing the comparison algorithm. Repeat on the same machine before drawing regression conclusions.

A release build alone does not exercise these workflows. Keep platform results and unresolved data-loss, overwrite or recovery issues visible in the candidate review.
