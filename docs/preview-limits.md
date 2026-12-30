# Reading documents in Mimikit

Use **Preview** to inspect a file and **Source** to read its text when both views are available. Choose an application from **Open with** or the arrow beside **Open**. This preference stays on this computer. Select **Forget app** to remove it. Only choose applications you trust.

- **Markdown** supports local images and links to indexed files in the same root. Links inside ZIPs stay inside that archive. Remote URLs, raw HTML, and ambiguous archive names are inactive.
- **CSV and TSV** use the first row as column names. Click a heading to sort, drag its edge to resize, or focus the edge and use the arrow keys. Formulas stay as text.
- **JSON and YAML** show collapsible data. Search includes each matching item’s parents. YAML aliases and custom tags fall back to source.
- **Source files** use lightweight syntax highlighting. Search shows matching lines. Fold controls recognize braces and Python-style indentation. Scripts and shaders are never run by the viewer.
- **HTML files** stay under **Other**. Filter by `.html` or `.htm` to find them. The [source viewer](library-review/html-source.png) displays markup as text, without running scripts or loading linked resources. Search and wrapping controls appear when highlighting is available. Extract HTML files from ZIPs first. To run a trusted file, use **Open with** and choose your browser.
- **PDF** shows one page at a time. In full view use Page Up, Page Down, Home, End and + or −. Select the zoom percentage to fit the width. Links, attachments, forms and scripting are inactive. Use a dedicated reader for encrypted files or unsupported fonts and encodings.

## Limits

Text reads stop at 1 MiB. ZIP text must fit that limit and be UTF-8. Markdown and YAML readers accept up to 262,144 characters. Tables accept up to 20,000 rows, 128 columns and 60,000 cells. Trees accept 12,000 nodes and 40 levels. Code highlighting stops at 524,288 characters, 20,000 lines or 8,192 characters on a single line. Expensive parsing runs in disposable workers. Over-limit documents retain a plain text view when a safe text read is available.

The PDF reader accepts up to 32 MiB and 2,000 pages. Visible thumbnails and the current page have separate canvas budgets of 100,000 and six million pixels. Large embedded images can be omitted. Rendering uses the locally bundled PDF.js worker, without downloading fonts, scripts or codecs.

## Optional Blender stills

Mimikit normally shows the small picture saved in a .blend file. A GLB in the same pack can be viewed separately. To create a larger still, choose a trusted local Blender installation, select **Create a still with Blender**, confirm that you trust this file and choose **Generate preview**. Scanning and browsing never start Blender. Use **Cancel rendering** to stop an active job. Choosing another file also cancels it. **Forget app** removes the local application preference.

Blender 4.2 through 5.x runs with factory settings, offline mode and automatic scripts disabled. Mimikit passes it a temporary copy. A fixed preview script renders visible mesh geometry into a new scene. The resulting picture uses plain shading and omits modifiers, external textures and animation. Use only trusted files. The subprocess has the permissions of your account and runs without OS sandboxing.

The job accepts files up to 256 MiB on filesystems that supply a stable identity. One render runs at a time with a 45-second deadline. The resulting 768 × 768 PNG is kept in the ordinary preview cache. Clearing previews removes it. Changed files require another explicit render. If the installed Blender version, graphics driver or scene is unsupported, the saved thumbnail and companion files remain available.

## Bundled libraries

The viewer loads Marked for Markdown tokens, YAML for YAML documents and PDF.js for PDFs on demand. The bundled licenses are [Marked](../public/licenses/marked.txt), [YAML](../public/licenses/yaml.txt) and [PDF.js](../public/licenses/pdfjs-dist.txt).
