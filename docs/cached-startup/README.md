# Opening a saved library

![Saved page during a folder check, with an offline archive](preview.webp)

For 10,000 or more available assets, the opening page shows up to 96 selectable cards. Each folder total comes from the saved database and excludes missing records. An offline folder keeps its last saved count. The app can show a cached thumbnail or a placeholder while the folder is being checked.

Only the first 96 IDs from the unfiltered Library order are remembered in WebView storage. If any ID is absent, hidden or invalid, SQLite supplies a fresh page. Restoring a backup can change the records behind those IDs. Paths, metadata, thumbnail keys and totals always come from the open database.

## Checks for reviewers

1. Reopen a populated test profile with one root unavailable. Check the saved totals. Try clicking a card or using the arrow keys while the loading message is visible. Search, drag, open and bulk operations should be absent until the full library arrives.
2. Verify the selection survives the transition only for the same ID, root and path. Choosing a card opens Library even when Home is the preferred start view. With no interaction the preferred view wins.
3. While a scan runs, change an asset, remove another and compare the final library with an independent directory listing. Reconnect the unavailable root and rescan. Cancel a scan midway and check for the incomplete warning.
4. In a disposable profile, corrupt or remove `mimikit.firstPage.v1` and restart. Repeat with a restored backup. Check that no stale path appears. A failed full load should show a retry action.
5. Run `make check`. Store tests hold the full response open, inject changes, skip a revision and exercise an ID with a different path. Rust tests cover current database membership, incorrect hints, scan states and source checks.

## Windows timings

Use the [local timing probes](../candidate-validation.md) with an isolated app identifier, production Vite assets on loopback and an optimized Tauri host (`cargo build --release --locked`). Keep the identifier, port, database and WebView profile the same across builds. Disable automatic update checks, use the ungrouped Library and warm the thumbnail cache. Alternate 1.0.2 (`1b0d3c3`) and this PR in AB / BA order for ten fresh processes per build per fixture.

The launcher records process start, then dispatches a click after two animation frames from the first option appearing. Add `grid.selection` to the elapsed time at that click. The selection must remain visible after the full snapshot. Estimate full grid time by adding the difference between `startup.ready` and `grid.first` to the launch-to-click time. On 1.0.2 the first grid is already complete. For the two-root cases the launcher also checks the native log every 55 ms until both the grid and the 12,000-file scan have finished.

The [raw samples](windows.csv) use milliseconds except for lock waits (µs) and peak working set (MiB). Blank cells are unmeasured or inapplicable. The runs use Windows x64 build 26300 on an NVMe SSD. The generated local folder has 40 PNGs and 11,960 numbered text files. The offline case adds an absent archive with 231,000 visible records and 137,000 missing records, one rated. The slow case adds 20,000 empty leaf directories under 100 parents to the local folder. This stresses watcher setup and traversal. It does not measure SMB latency or a physical disconnect.

Each value is **median / p95 in ms**. With ten runs, p95 is the slowest sample. The slow series overlapped a release build, so treat its tail as a stress result.

| Fixture | Launch to selection, 1.0.2 | Launch to selection, PR 1 | Click to selection, PR 1 | Full grid, 1.0.2 | Full grid, PR 1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Local | 492 / 747 | 500 / 598 | 35 / 71 | 456 / 703 | 467 / 555 |
| Offline | 1,272 / 2,698 | 519 / 1,066 | 23 / 34 | 1,236 / 2,661 | 1,289 / 1,829 |
| Slow walk + offline | 1,346 / 2,209 | 568 / 2,131 | 24 / 52 | 1,299 / 2,030 | 1,339 / 4,010 |

On the offline fixture the saved page took 26 ms at the median. Its serialized JSON measured 21,873 bytes against 41,195,065 for the full catalog. Full request time rose from 550 to 613 ms and unpacking from 17 to 24 ms. The decoder is shared and unchanged. The extra 6–7 ms of unpacking recurred in the slow run, so recheck it and the slow full-grid tail at staging. The first interaction improved by 59% while full grid time rose about 4%.

Median time until the full grid and local scan were both complete was 1,292 → 1,345 ms offline and 6,681 → 6,722 ms with the slow walk. All 60 selections survived. The local paths matched a separate directory listing, and the offline counts and test rating survived. The slow run sampled the native host's peak working set for nine launches per build (350.5 → 352.3 MiB maximum, excluding WebView processes). Page and snapshot queries recorded zero microseconds waiting on the database mutex. The main database used 45,711,360 bytes before the two-root runs. The page query test checks zero writes. This run did not count background scan writes.
