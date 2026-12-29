# Reviewing the library browser

Start with a disposable library. Preserve the automatic pre-upgrade backup if you need to reopen the library in 1.1.0. See [upgrade validation](../upgrade-validation.md) and [folder settings](../folder-preferences.md).

## What to try

1. Pin a nested folder and change its icon, icon color and row color. Rename it while Mimikit is watching. Scroll past item 50, change branches and use the breadcrumbs, Back, Forward and Alt+Up. Check that navigation inside a collection or pack retains that scope.
2. Search for a rare extension, select two types and collapse the list. Both should stay visible, with counts. Save filters, switch layout, save the view and reopen the library. Check the same result and scroll position. Try a narrow window with Columns.
3. Group by pack, rating or file type. Sort within a group, select a range, compare two images and return to the same layout. Test a partial last row in Contact Sheet. Include missing files and an offline root.
4. [Browse a ZIP](../zip-browsing.md), read its Markdown, inspect a linked file and extract only selected members. Compare versions, including an unavailable member. Verify credits, project export and recovery with the original archive offline using the [desktop checks](../candidate-validation.md).
5. Review [preview limits](../preview-limits.md). Test transparent EXR, layered art, animated frames, long PDFs and an unsupported document. Inspect a Blender thumbnail without starting Blender. Test optional rendering only on a generated project with a trusted installation.
6. Repeat with keyboard navigation, long labels, high contrast, reduced motion and display scaling. Check all seven languages and both small and wide windows. Record inaccessible actions, clipping and lost focus by platform.

## Evidence

The links show the application UI with sample data and a simulated desktop bridge. The version label stays at the last published version until staging.

[Folder gallery](library.png) · [Folder appearance](customize.png) · [Extension filters](filters.png) · [Markdown](markdown.png)

The Windows upgrade job builds the integrated app and runs the [walkthrough](../../scripts/validate-upgrade.journey.mjs) after backup and restore for each published baseline. Check the screenshots from both profiles, including the saved view after restart. A failed step captures the window before exiting. Use the packaged desktop and updater matrix at staging.

## Repeatable checks

Run `make check`, then `npm run build` and `node scripts/validate-desktop.mjs`. With `MIMIKIT_TEST_BLENDER` set to a trusted executable, run the opt-in test with `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib disposable_blender_workbench -- --ignored`.

Use a trusted checkout of 1.1.0 as the optional argument to the view benchmark.

```sh
node --experimental-strip-types scripts/bench-views.mjs ../mimikit-1.1.0
```

This alternates ten fresh processes per build and size. The summary gives median and nearest-rank p95 in milliseconds and peak working set in MiB. It times **view logic** on 10k, 100k and 380k generated assets. It excludes layout, painting, IPC and scanning. Compare the native snapshot separately with [bench-snapshot.ps1](../../scripts/bench-snapshot.ps1) and optimized test executables built with `cargo test --locked --release --lib --no-run --manifest-path src-tauri/Cargo.toml`.

Before release, alternate ten optimized desktop launches per build on the same machine. Separate cold indexing, migration and a saved library. Measure time to saved grid, folder return, selection and filters, peak memory, disk reads and writes, archive cancellation and background work. Aim for medians under 1.5 seconds to the saved grid and under 100 ms for each interaction. Investigate regressions over 20%. Check for redundant scans, offscreen parsing and unexpected tool launches. Stop on a failed restore, wrong-file action or stale verification.
