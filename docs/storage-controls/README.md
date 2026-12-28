# Preview storage checks

## Windows desktop rehearsal

Use a disposable profile. Import 48 generated 1024 × 1024 RGB noise PNGs. Wait for the grid and request a full preview of every file. Save a library backup and record SHA-256 hashes of the sources and backup. Reopen the profile so only the visible thumbnails are in use.

In **Settings → Backups and storage**, choose **128 MB**, then **Trim to limit**. Check the proposed savings before confirming. In this Windows x64 debug host with the production UI, the review proposed seven files. The storage report stayed unchanged until **Remove previews**.

| Category | Before (bytes) | After (bytes) |
| --- | ---: | ---: |
| Thumbnails | 4,726,728 | 4,726,728 |
| Full previews | 151,058,880 | 129,029,460 |
| Preview cache | 155,785,608 | 133,756,188 |
| Database | 249,856 | 249,856 |
| Local backups | 487,424 | 487,424 |

Removing seven previews reclaimed **22,029,420 bytes**. The UI rounds this to 21 MB. Source and backup hashes matched. The cache limit applies to thumbnails and full previews. The counts use file lengths and SQLite page sizes. Filesystem allocation, temporary journals, old cache locations and backups saved elsewhere are outside this measurement.

[Before](before.webp) · [Review](review.webp) · [After](after.webp) · [French high contrast](fr.webp)

![Review of seven previews with the current thumbnails protected](review.webp)

At 935 × 740 with high contrast and reduced motion, tab from the budget to **Clear cache**, press Enter, then Tab and Enter to cancel. Check for focus on the confirmation and its return to the budget. This passed with no horizontal panel overflow in English, Spanish, French, German, Brazilian Portuguese, Japanese and Simplified Chinese.

## Safety and recovery

- **No limit** is the default. A selected limit enables background trimming after the first minute and about every 30 minutes. The oldest recorded uses go first, with modification time as a fallback. Files served during this session, missing items and unverified orphans can leave the cache above the limit.
- The host rebuilds a manual review before applying it. A stale confirmation and a destination inside the library were rejected. Temporarily renaming the generated library folder blocked cleanup with the offline message. Restore the folder and rescan before retrying.
- **Review unused files** requires a prior record of the file identity and no matching catalog key. Older orphans without a record stay in place. The device-local access journal stores fingerprints and timestamps. Only direct children of the two reserved directories qualify.
- **Move cache** needs room for the copy plus 16 MiB. It verifies copied content before publishing the selection. In the Windows app, move to a disposable folder, restart, use **Switch back** and restart again. Both copies of the thumbnails and previews matched the original hashes after both restarts. The sources and backup also matched. If the new location is unavailable on launch, Mimikit tries the previous location, then the default.
- **Compact library** requires at least 64 MiB of free pages covering at least a quarter of the database, and headroom for three database sizes. The operation first verifies a separate `before-cleanup-*.db` recovery copy. Restore it from **Backups and storage** if needed.

Run `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib storage::` for oldest-first trimming, preview use after review, stale replacements, directory swaps, hard links, missing items, insufficient space, read-only destinations, a changed second file during copy, disconnected destination fallback and backup recovery after compaction. The volume-loss test renames a temporary directory. Physical drive removal, macOS and Linux were outside this Windows rehearsal.
