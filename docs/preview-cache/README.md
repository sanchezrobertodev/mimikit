# Reusing visible previews

## Windows rehearsal

The baseline is the merge of #127 (`47a2cad`). Both builds used a production Vite bundle and a Windows x64 debug Tauri host (build 26300, NVMe), separate application identifiers, the same local files and a 1340 × 940 WebView2 viewport. Each pair used two fresh app processes. The order alternated across ten pairs. The test profile opened the ungrouped Library sorted by name with automatic update checks off.

[Raw launch measurements](launches.csv) include the earlier trial and a repeat after the last changes to startup validation and stale response handling. A third run followed the Windows atomic write fix with the compiler idle. The table uses this last run. With ten launches, p95 is the maximum.

| Median / p95 | Baseline | Candidate |
| --- | ---: | ---: |
| Grid to visible preview (ms) | 27.50 / 48.30 | 0.40 / 28.30 |
| Navigation to grid (ms) | 170.65 / 259.00 | 188.90 / 258.90 |
| Navigation to visible preview (ms) | 197.70 / 292.80 | 189.15 / 259.30 |
| Peak native host working set (MiB) | 41.80 / 44.47 | 41.97 / 42.73 |
| Sampled WebView JS heap (MiB) | 5.82 / 5.84 | 5.85 / 5.87 |

The baseline made 28 individual thumbnail requests per launch including overscan. The candidate made 1 batch per launch for 22 lookups. All 220 warm lookups hit the cache. No new image decode or model/video render command was sent on these warm launches. The WebView still decodes the PNGs for display.

Cache size stayed at 455,501 bytes across the ten candidate launches. The baseline retained older entries after the texture change. Compare growth within each run, as the profiles have different cache histories. Peak working set covers the native process only. The JS heap sample came after previews loaded and excludes GPU memory. Response bytes, database writes and lock waits, full reconciliation and installed startup were not measured here.

The initial run measured grid-to-preview medians of 48.15 and 24.90 ms. Another repeat overlapped compilation and measured 232.35 and 43.65 ms with much higher tails. Raw values use two decimals. Frame scheduling, window resizing and background activity affect these local measurements. They are not release benchmarks.

The four-writer regression initially exposed a Windows sharing violation. Closing each temporary handle before publishing and serializing the final rename on Windows passed 25 repeats of 40 writes to the same output, followed by the full suite.

The probe checked both conditions on each animation frame. A sub-millisecond interval means it found the grid and a loaded thumbnail during the same callback. It does not measure sub-millisecond rendering. The median grid observation itself came later on the candidate. The smaller improvement in navigation-to-preview time is the more useful end-to-end comparison.

## Repeat the checks

1. Create a disposable folder containing a copy of [the crate fixture](../first-export/harbor-props), keeping its material and textures together. Add 360 copies of its 96 × 96 cedar texture named Tile 000 through Tile 359, a local copy of Geist Latin regular WOFF2 and a silent WebM test pattern. The Windows run used a 320 × 200 VP8 test pattern at 12 fps for 1.5 s. The library has 365 assets.
2. Import the folder in a separate profile. Let the previews finish and relaunch. Count thumbnail commands and rows with a cached path. Measure the first animation frame with a library grid, then the first with a visible loaded thumbnail. This interval includes scheduling and image loading. Navigation times start at the document's time origin and exclude process creation.
3. Scroll between the top and 8,000 px on 24 successive frames. Return to the top and check the image, rendered OBJ, video frame and live font. The font card uses a registered font face. The separate PNG for indexing and tag suggestions uses the disk cache. Check both paths with `make check`.
4. Replace only the copied texture while the app is open. Check the image and the OBJ together. Restore the texture. Both refreshes passed in the Windows run. The model PNG recorded both the MTL and the texture. Model dependencies use indexed paths and versions inside the root. Changes outside the catalog are outside this test.
5. Clear previews in the disposable profile. Check that disk use drops to zero and a save with the old generation fails. Reopen twice. The first grid rebuilt 20 image thumbnails and two rendered previews, using 455,501 bytes. The next launch reused all 22. The backend tests cover concurrent writers and PNG corruption, including an intact header with a truncated payload.
6. In a 940 × 740 window, select high contrast, emulate reduced motion, focus the assets and press Right Arrow. The grid or list kept focus and selected an asset in each of the seven languages. [French list view](ui-fr.webp)

### Before the edit

![The cedar texture and crate share the same pattern](warm.webp)

### After changing just the texture

![The source and the rendered crate now show the chest icon](new-texture.webp)

## Limits and recovery

- The scheduler retains paths and charges an estimated RGBA footprint against 32 MiB with a 32 KiB minimum per entry. Off-screen cards release their images. Idle font faces are evicted by source bytes (16 MiB) and count (200), keeping active faces available. WebView2 controls actual decoded allocations and the GPU cache.
- A queued job without subscribers is dropped. Video cancellation releases the decoder. A native decode or Three.js load already in progress may finish. The scheduler discards late results, and a cache clear invalidates older saves.
- Rebuilding or clearing these previews leaves catalog edits, source files and backups in place. Disk budgeting and relocation are separate work. Use **Settings → Backups and storage** to clear the preview cache if a renderer has left unusable entries.
