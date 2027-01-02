<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="96" alt="">
</p>

# Mimikit

Find sprites, models and sounds across folders and ZIPs. Mimikit is a free, open-source desktop app that leaves your game assets where you put them. No account required.

**[Download Mimikit](https://github.com/sanchezrobertodev/mimikit/releases/latest)** · [What's new](CHANGELOG.md) · [First export](docs/first-export.md) · [Support the project](https://ko-fi.com/sanchezrobertodev)

![Mimikit showing a pinned folder and a gallery of game assets](docs/library-review/library.png)

*Folder gallery with a sample library in Mimikit 1.2.0.*

## Try it

1. **Import a folder.** Right-click a folder to pin it, give it a color or show it in your file manager.
2. **Find a file.** Search by name or tag. Use **More filters** to find an extension or save a search. Choose a layout, grouping and sort order.
3. **Inspect it.** Press **Space** for a quick look or **Enter** for a larger view. Read a pack’s Markdown guide, preview a saved HTML page or compare two images. Press **?** to see the shortcuts.
4. **Use it in a project.** [Try a first export](docs/first-export.md) with the sample crate. Mimikit can copy the model, its material and texture together and keep a record of the credits.

## Install

| Platform | Filename ends in |
| --- | --- |
| Windows x64 | `x64-setup.exe` |
| macOS on Apple silicon or Intel | `universal.dmg` |
| Linux x64 | `amd64.AppImage` or `amd64.deb` |

Windows and macOS may warn about an unverified publisher. Use the [official release](https://github.com/sanchezrobertodev/mimikit/releases/latest). [Updates](docs/updates.md) are built in except for the `.deb`, which you update manually.

On Windows, choose [Minimize to tray](docs/library-reference.md#windows-system-tray) when closing Mimikit. Press **Ctrl+Shift+M** to bring it back.

## Explore the library

- **Browse** with Grid, List, Folder gallery, Filmstrip, Columns, Details, Masonry or Contact Sheet. [Save a view](docs/saved-views.md) for a folder, pack or collection.
- **Inspect a pack** before unpacking it. [Search inside ZIPs](docs/zip-browsing.md), preview files, compare versions and extract only what you need. Existing files are skipped.
- **Explore [HTML artifacts](docs/preview-limits.md#browsing-html)** from Claude, Codex or your own projects. Preview them with scripts off, switch to Source or run a trusted page offline.
- **Preview files** including Markdown, tables, code, PDFs, layered artwork and saved Blender images. See [format limits](docs/preview-limits.md).
- **Organize your work** with tags, ratings, collections and [project workspaces](docs/project-workspaces.md). Review duplicates and missing files before cleaning up.
- **Keep a backup.** [Folder settings](docs/folder-preferences.md), tags and notes live in your library. Backups include private purchase notes in plain text. Keep the automatic backup if you might downgrade.

Optional features include [local search by meaning](docs/search-by-meaning.md), [Ask](docs/ask.md), [tag suggestions](docs/suggest-tags.md) and [agent tools](docs/ai-agents.md). The guides explain what each feature downloads or shares.

## Contribute

Thanks to [zhangzifan69-a11y](https://github.com/zhangzifan69-a11y) for contributing the [Windows tray, global shortcut and single-instance support](https://github.com/sanchezrobertodev/mimikit/pull/74).

Install Node.js 24, stable Rust and the [Tauri prerequisites](https://tauri.app/start/prerequisites/). Run `npm ci` and `npm run tauri dev`. Use `make check` before opening a pull request.

[Shortcuts, storage and troubleshooting](docs/library-reference.md) · [Translations](src/locales/README.md) · [Release guide](docs/releasing.md) · [MIT license](LICENSE)
