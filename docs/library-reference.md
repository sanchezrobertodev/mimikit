# Library reference

[Back to Mimikit](../README.md) · [First export](first-export.md) · [ZIP browsing](zip-browsing.md) · [Preview limits](preview-limits.md)

## Keyboard shortcuts

| Keys | What they do |
|---|---|
| <kbd>Ctrl/⌘ K</kbd> or <kbd>/</kbd> | Search |
| <kbd>Ctrl/⌘ Enter</kbd> in the search box | Ask Claude to write the search (AI on) |
| <kbd>Shift+Enter</kbd> in the search box | Search by meaning |
| <kbd>Space</kbd> | Side panel |
| <kbd>Enter</kbd> | Full screen |
| <kbd>←</kbd> <kbd>→</kbd> | Previous / next asset |
| <kbd>Alt+←</kbd> / <kbd>Alt+→</kbd> | Back / Forward |
| <kbd>Alt+↑</kbd> | Parent folder |
| <kbd>F</kbd> | Favorite |
| <kbd>1</kbd>–<kbd>5</kbd>, <kbd>0</kbd> | Rate, clear the rating |
| <kbd>Shift</kbd>/<kbd>Ctrl</kbd>-click, <kbd>Ctrl+A</kbd> | Select |
| <kbd>Shift+F10</kbd> or the Menu key | Open actions in the grid or list |
| <kbd>Ctrl+Z</kbd> | Undo |
| <kbd>Esc</kbd> | Step back |
| <kbd>?</kbd> | All shortcuts |

Filters keep hidden selections, but actions and drags only include selected assets in the current results.
Use **Deselect hidden** to drop the rest. Right-click an asset or use the selection bar to edit tags, favorites
and collections or copy files. In a collection, **Copy to folder…** lets you choose the selection, current results
or whole collection. Review names and unavailable files before copying. **Preserve folders** keeps relative paths
and separates different source roots.

## Windows system tray

When closing the window, choose **Minimize to tray** to keep Mimikit running or **Quit Mimikit** to exit. Press **Esc** to cancel. If you select **Remember my choice**, you can change it later under **Settings → General → When closing the window**.

- Click the tray icon or right-click it and choose **Show Mimikit**. Look under the taskbar’s up arrow if the icon is hidden. If the icon disappears, launch Mimikit again to bring the existing window back.
- Press **Ctrl+Shift+M** from another app. If the shortcut is taken, change it or turn it off under **Settings → General → Bring Mimikit to the foreground**.
- To exit from the tray, right-click the icon and choose **Quit Mimikit**. Let any copies or imports finish first.

While hidden, previews pause and large 3D scenes can unload. A preview may take a moment to reload. Start playback again when you return. Copies and scans can continue in the background. Your folder refresh setting stays the same, including **Manual**.

## File handling

Removing a folder from the library leaves its files in place. **Copy to folder** creates new files. In **Duplicates**, Mimikit checks that the extra copies are still identical before moving them to the Trash with your confirmation. If a file moved while Mimikit was closed, [relink it](first-export.md#if-a-file-moves).

## Storage and backups

| Data | Location |
| --- | --- |
| Files, tags, ratings, notes, packs, credits, project history, [pins and folder appearance](folder-preferences.md) | `asset-den.db` in the app data folder holds the index and metadata. Original assets stay in your folders. |
| Automatic backups and the copy made before a restore | `backups/` in the app data folder. Use **Settings → Backups and storage → Show folder**. Treat backup copies as private. |
| Thumbnails and previews | `thumbs/` and `previews/` in the selected cache folder |
| [Saved views](saved-views.md), presets, UI preferences and agent access settings | Local storage on this device |
| Agent bridge port and token | `agent-bridge.json` in the app data folder while enabled |
| Local search model and runtime | `models/` in the app data folder when enabled |
| Rebuildable search index | `meaning.db` in the app data folder, excluded from backups |

## Troubleshooting

- If the updater is missing, check [which builds support updates](updates.md). Debian users install a new package manually.
- If a preview falls back to an icon, check the [format and size limits](preview-limits.md). Video and audio playback depend on the system webview. Linux may need GStreamer plugins for MP4 or H.264.
- If a saved layout is missing on a new computer, create it again on that device. A restored library includes folder appearance and pins.
- For search availability and indexing, see [Search by meaning](search-by-meaning.md). See [Ask](ask.md), [Suggest tags](suggest-tags.md) and [AI agents](ai-agents.md) for optional integrations and data sharing.

## Development

Run `npm ci` and `npm run tauri dev` from the project root. Run `make check` before pushing. Use [library review](library-review/README.md) to test large libraries and [candidate validation](candidate-validation.md) for the desktop and packaging checks.

- `make icons` rebuilds the application icons from `icon/`.
- After editing `src/agent/tools.ts`, set `UPDATE_TOOLS=1` and run `node --experimental-strip-types src/agent/tools.test.ts` to refresh the offline tool list.
- [Translation guide](../src/locales/README.md) · [Release guide](releasing.md) · [UI design](../design-system/mimikit/MASTER.md)
