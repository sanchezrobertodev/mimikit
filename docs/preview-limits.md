# Reading documents in Mimikit

Use **Preview** to inspect a file and **Source** to read its text when both views are available. Choose an application from **Open with** or the arrow beside **Open**. This preference stays on this computer. Select **Forget app** to remove it. Only choose applications you trust.

- **Markdown** supports local images and links to indexed files in the same root. Links inside ZIPs stay inside that archive. Remote URLs, raw HTML, and ambiguous archive names are inactive.
- **CSV and TSV** use the first row as column names. Click a heading to sort, drag its edge to resize, or focus the edge and use the arrow keys. Formulas stay as text.
- **JSON and YAML** show collapsible data. Search includes each matching item’s parents. YAML aliases and custom tags fall back to source.
- **Source files** use lightweight syntax highlighting. Search shows matching lines. Fold controls recognize braces and Python-style indentation. Scripts and shaders are never run by the viewer.
- **HTML files** stay under **Other**. Filter by `.html` or `.htm` to find them. Open **Preview** at desktop or phone width, or switch to [Source](library-review/html-source.png) to search the markup. Static previews support common HTML, inline styles, embedded raster images and basic SVG. Thumbnails and static previews never run scripts. Extract HTML files from ZIPs first.
- **PDF** shows one page at a time. In full view use Page Up, Page Down, Home, End and + or −. Select the zoom percentage to fit the width. Links, attachments, forms and scripting are inactive. Use a dedicated reader for encrypted files or unsupported fonts and encodings.

## Browsing HTML

Save the artifact as a complete `.html` or `.htm` file and import its folder. A chat link, JSX component or project that needs a development server must first be exported as HTML.

Select a file in the [contact sheet](library-review/html-contact.png). Double-click the preview in the side panel for a larger view. The device button switches between desktop and [phone width](library-review/html-phone.png). In full screen, use Tab to focus the page, Page Down or Page Up to scroll and Tab again to return to the controls.

**Linked pictures** appear automatically in Preview, Run and contact sheets. Mimikit checks the original `<img src>` references against the library index. Relative paths and local `<base href>` directories work within the same imported root. Keep the HTML and its picture folders under that root. Remote images, links through symlinks, CSS backgrounds, animated files and paths created by scripts are excluded.

Mimikit checks up to 24 distinct references per page and six per card. Linked PNG, JPEG and WebP images must fit within 8 MiB and 16 megapixels each, with a combined limit of 12 MiB and 32 megapixels. Cards use reduced images. If pictures are missing, check the index, the paths and these limits.

### Run a trusted file

In full screen or Filmstrip, choose **Run** and confirm **Run once**. [Running offline](library-review/html-running.png) supports basic inline JavaScript, including buttons, sliders, tabs, timers, SVG and simple 2D canvas drawings. Only interact with files you trust. Avoid entering private information.

Some older WebKit versions on Linux and macOS block input inside the isolated viewer. Mimikit checks this before offering **Run**. If controls are unavailable, use **Preview** or **Source**. For a trusted file, **Open with** can launch your regular browser outside Mimikit’s offline restrictions.

**Restart** resets the page. **Stop** returns to the static preview. Switching to Source, closing the viewer, selecting another file or detecting a changed revision also discards the session. The original stays unchanged.

Scripts run in a separate QuickJS worker with a virtual document. They have no access to app commands, other files, network services, downloads or browser storage. Some browser APIs, external scripts, JavaScript modules and WebGL are unavailable. If a trusted page needs these, use **Open with** to choose a browser. A page that takes too long or fails to run returns to Preview.

### Interactive maps and advanced canvas on Windows

For a trusted, self-contained page, choose **Browser preview** and **Open once**. This opens the HTML in a separate WebView2 window with a temporary profile. It has a real browser layout engine and supports features such as image buffers, paths and canvas zoom. It receives only the selected HTML. Pictures and fonts need to be embedded in the file for this mode. External resources, navigation, downloads and app commands are blocked. Avoid sharing files or entering private information.

Close the window, press **Stop** in Mimikit or switch files to end the session. Changes are discarded. This option requires a compatible Windows WebView2 runtime. On other systems use **Open with** for trusted files that need a full browser.

### Thumbnail storage

Only cards near the viewport request a preview. Scanning alone never renders HTML or runs scripts. Mimikit renders up to two cards at a time and keeps the last 64 in memory.

Complete static images can be reused after a restart, including when the original folder is offline. The disk cache holds up to 512 cards or 32 MiB, whichever comes first. Each PNG is at most 256 KiB. Older cards are removed first. Incomplete previews and pages the system webview cannot capture stay in memory only.

Rescan after moving a file or changing a linked image if the watcher missed it. A changed file, picture or rendering policy invalidates the saved preview. Clearing previews in Storage leaves the originals untouched. Mimikit 1.2.0 lists these files under **Other** without the new viewer and ignores this cache.

## Limits

HTML previews require a complete text read within 1 MiB. The viewer limits parsing to 12,000 nodes, 60 levels of nesting and 2.5 seconds. Missing or unsupported content can leave part of the page blank. The contact sheet keeps filenames visible and falls back to a file card if there is no static preview.

Run accepts up to 64 inline scripts. Its JavaScript heap is limited to 32 MiB. The viewer accepts up to 6,000 output nodes, four canvases of up to 1,024 × 1,024 pixels each and 512 drawing operations per update. Updates run at most 25 times a second.

Text reads stop at 1 MiB. ZIP text must fit that limit and be UTF-8. Markdown and YAML readers accept up to 262,144 characters. Tables accept up to 20,000 rows, 128 columns and 60,000 cells. Trees accept 12,000 nodes and 40 levels. Code highlighting stops at 524,288 characters, 20,000 lines or 8,192 characters on a single line. Expensive parsing runs in disposable workers. Over-limit documents retain a plain text view when a safe text read is available.

The PDF reader accepts up to 32 MiB and 2,000 pages. Visible thumbnails and the current page have separate canvas budgets of 100,000 and six million pixels. Large embedded images can be omitted. Rendering uses the locally bundled PDF.js worker, without downloading fonts, scripts or codecs.

## Optional Blender stills

Mimikit normally shows the small picture saved in a .blend file. A GLB in the same pack can be viewed separately. To create a larger still, choose a trusted local Blender installation, select **Create a still with Blender**, confirm that you trust this file and choose **Generate preview**. Scanning and browsing never start Blender. Use **Cancel rendering** to stop an active job. Choosing another file also cancels it. **Forget app** removes the local application preference.

Blender 4.2 through 5.x runs with factory settings, offline mode and automatic scripts disabled. Mimikit passes it a temporary copy. A fixed preview script renders visible mesh geometry into a new scene. The resulting picture uses plain shading and omits modifiers, external textures and animation. Use only trusted files. The subprocess has the permissions of your account and runs without OS sandboxing.

The job accepts files up to 256 MiB on filesystems that supply a stable identity. One render runs at a time with a 45-second deadline. The resulting 768 × 768 PNG is kept in the ordinary preview cache. Clearing previews removes it. Changed files require another explicit render. If the installed Blender version, graphics driver or scene is unsupported, the saved thumbnail and companion files remain available.

## Bundled libraries

The viewer loads Marked for Markdown tokens, YAML for YAML documents and PDF.js for PDFs on demand. The bundled licenses are [Marked](../public/licenses/marked.txt), [YAML](../public/licenses/yaml.txt) and [PDF.js](../public/licenses/pdfjs-dist.txt).
