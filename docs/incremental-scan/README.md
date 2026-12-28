# Folder refresh

![Three refresh choices under Settings → Library](settings.webp)

Both automatic modes check every root on open. A watcher cannot account for changes made while Mimikit was closed. During a session, file events update individual paths and overlapping directory events share the outermost dirty subtree. A worker finishes its current walk before replaying events for that root. Unknown events, overflow or an incomplete directory check request full verification. Directory timestamps never authorize skipping a subtree.

Smart refresh checks again after 30 minutes. Always verify uses 5 minutes. A timer checks once a minute and skips busy roots. These checks cover silent event loss. Manual refresh skips startup scans, live watching and scheduled checks. Newly added or reconnected folders and explicit rescans still run. Existing work can finish when switching modes. The preference is stored in the library's settings table and follows a restored database.

The scanner keeps one bit per unchanged ID in blocks of 4,096 IDs with a 4 MiB bit budget per worker. Sparse overflow uses a private SQLite temporary file. Inserts, changes and reconnects retain their timestamps. An incomplete traversal or a changed directory identity skips the missing-file sweep. A successful walk commits any missing records in batches of at most 500.

## Reproduction

1. Run `make check`. The native tests cover renames, same-size replacements, interrupted walks, unavailable mounts, stale copy sources, backup recovery and ID spillover.
2. In a disposable test library, add a nested folder with 100 files. Rename the folder and edit one file while watching. Compare paths and sizes with an independent listing and an explicit full scan.
3. Select Manual refresh, add another file and reopen Mimikit. Check that the saved list remains unchanged until Rescan. Enable Smart refresh, close Mimikit, edit a file, then verify the change appears on reopen.
4. Enable [local timing](../candidate-validation.md#local-app-timings). The native event `watch.backlog` reports pending plus arriving events for one root before applying the limit. In the Windows run the deliveries reached 9, 93 and 3 events. A separate queue test delivers 2,049 events during an active walk and checks that one full verification replaces the overflowing backlog. The scan microbenchmark has no concurrent watcher.

## Scan benchmark

Use the same ignored test on both revisions. On the baseline, copy only `reconciliation_bench` into the existing scan benchmark module. Compile once per revision, then launch each test executable in a fresh process with `--exact scan::bench::reconciliation_bench --ignored --nocapture`. Alternate AB / BA over ten pairs.

```sh
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib --no-run
```

Windows x64 on NVMe SSD. The baseline is the merged PR 1 (`657b69b`). Each sample starts with a new database and 10,000 generated text files in 20 folders. After import, run a clean verification, then edit 100 files, remove 10 and add 10. Verify once more with no further changes. SQLite total changes include trigger writes. Peak working set covers the entire native test process including setup. File generation and edits are outside the timed walks.

[Raw samples](windows.csv) show the process order and individual runs. Each time below is the median / nearest-rank p95 in milliseconds. The p95 is the maximum of ten samples.

| Walk | PR 1 | PR 2 | SQLite writes per walk |
| --- | ---: | ---: | ---: |
| Unchanged | 163.56 / 341.40 | 119.84 / 137.13 | 10,000 → 0 |
| Mixed | 187.07 / 258.07 | 158.35 / 211.11 | 10,011 → 121 |
| Unchanged after edits | 167.01 / 188.43 | 120.84 / 151.57 | 10,000 → 0 |

Both versions reported exactly 120 visible changes in every mixed run. Median peak working set was 9.6 MiB for each build, with maxima of 9.7 and 9.8 MiB respectively. This measures the native scan test process. It excludes the desktop WebView, watcher setup and actual network storage.
