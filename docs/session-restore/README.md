# Resume the last workspace

Choose **Settings → General → Start on → Resume**. Home remains the default. Switching to Home or Library clears the saved workspace. Existing preferences such as sort order and recent folders remain independent.

![Resume in General settings](settings.webp)

Resume keeps one local record with the view, folder, search text, filters, sort and visible selection. It includes paths and a library identifier. The record is limited to 65,536 characters. Selections over 128 items are omitted as a whole. Project dialogs, previews and temporary similarity results stay closed.

## Check a relaunch

1. In a disposable library, open a folder with enough images to scroll. Sort by size, scroll partway through a row and select two images. Close and reopen Mimikit at the same window size.
2. Check the folder, sort, first visible row and both selections. Press an arrow key without clicking. Repeat in grouped list mode.
3. Change the search text and type filter. Remove the first visible asset from the catalog, keeping another selected asset. Check that the valid selection survives and the missing row is skipped.
4. Try a saved folder whose root has been relinked or removed. Check that a stale path opens Library. Restore a backup and verify that the previous selection cannot apply to reused IDs. A click on the saved startup page also takes priority over Resume.
5. Choose Home or Library, then restart. Check that the selected start view opens without a restored search or selection.

### Windows desktop results

The Tauri debug host ran the production frontend in a separate profile with 180 generated tiles and one text file. The screenshots show the 1.0.2 version label carried by the development branch before release staging.

| Layout | Scroll before / after | First visible row offset before / after | Selected IDs before and after | Arrow key |
| --- | --- | --- | --- | --- |
| Grid | 2,824 / 2,824 px | −128 / −128 px | 116, 113 | Passed |
| Grouped list | 2,824 / 2,824 px | −24 / −24 px | 167, 164 | Passed |

Both layouts regained keyboard focus. Two further launches used a modified saved record. A missing anchor retained the valid selection with a search and image filter. A mismatched root path opened Library at the top with no selection. The separate `node scripts/validate-desktop.mjs` rehearsal restored a backup, checked the changed library identity and reconnected the root and projects.

![Tiles after relaunch with two selected images](resume.webp)

## Repeat the view cache comparison

Run `node --experimental-strip-types src/lib/workspace.test.ts --bench`. The exercise builds 100 folders of 1,000 images, visits each folder, then compares 40 repeat visits across four folders. Every pair must return the same assets in the same order.

| Local Node 24.14.0 sample | Median | p95 |
| --- | ---: | ---: |
| Filter and sort from the catalog | 2.703 ms | 3.338 ms |
| Read a warm view | 0.034 ms | 0.061 ms |

These timings cover filtering and sorting in memory. Process startup, rendering, thumbnails and disk access are outside the measurement.

The cache held 16 entries and 73,888 bytes of keys and row positions in this run. It retains at most 16 views, with a combined 1 MiB limit for keys and positions, excluding runtime overhead. Results above 65,536 rows, full-library results and dynamic rankings bypass storage. The sidebar and breadcrumbs share one current folder tree. Changes to assets, roots, notes, tag groups, sort or language invalidate the relevant cached results. The cache starts empty after a restart.
