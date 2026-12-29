# Copy a textured model into a project

Select **one** OBJ file and Mimikit can copy **three** files into your project. The model points to a material,
and the material points to a texture. This walkthrough shows how to keep those links intact and include credits.

<img src="first-export/result.webp" width="480" alt="The exported wooden crate in Mimikit's 3D viewer, with teal corners and gold stars on its faces">

## 1. Import the sample

If your model is in a ZIP, [extract the model, materials and textures together](zip-browsing.md) first.

Use the [Harbor Props sample](first-export/harbor-props) from this repository, or make a folder called
`Harbor Props` and download the three files below. On GitHub, use **Download raw file** for each one.
Keep the texture in a subfolder named `textures`.

| File | What it provides |
| --- | --- |
| [Crate.obj](first-export/harbor-props/Crate.obj) | The shape of the crate |
| [Crate.mtl](first-export/harbor-props/Crate.mtl) | The material and the path to the texture |
| [textures/cedar.png](first-export/harbor-props/textures/cedar.png) | The wood and metal details |

In Mimikit, choose **Import a folder** and select the folder containing `Crate.obj`. Wait for the scan to finish.
Double-click the model to check that it looks like the picture above. Press **Esc** to return.

## 2. Record the credit once

1. Choose **+** next to **Packs** in the sidebar. Select the folder containing all three files, including its
   subfolders. Set the title to **Harbor Props** and the creator to **Mimikit**. The cover and version are optional.
2. Choose **Save pack**. Beside the pack name, choose the **License** badge.
3. Review the sample's [MIT license](../LICENSE). Enter `MIT` in **License name**. **Pack tags** are for search
   terms such as `wood` and `props`.
4. In **Attribution text**, enter `Harbor Props · Mimikit sample` and `Copyright (c) 2026 Roberto Sanchez` on
   separate lines. Check **I reviewed this license and attribution**, then choose **Save record**.

<details>
<summary>See the pack and license fields</summary>

<img src="first-export/pack.webp" width="400" alt="Create pack with Harbor Props selected and cedar.png chosen as the cover">

<img src="first-export/license.webp" width="560" alt="License name MIT, attribution Harbor Props · Mimikit sample and Copyright (c) 2026 Roberto Sanchez, with review checked">

</details>

For your own packs, use the creator's terms and attribution. If a file has different terms, select it and choose
**License** in its side panel to override the pack record. **Use pack defaults** removes that override.

## 3. Preview the copy

1. Choose **Projects → Add project folder** and select a separate destination folder. An empty folder works for
   this example. Close Projects. Registering a destination leaves it out of your library unless you import it too.
2. In the library, right-click **Crate.obj** and choose **Copy**. With the keyboard, select the card and press
   **Shift+F10** to open the same menu.
3. Select your **Project destination**. Check **Include local glTF and OBJ dependencies in a new folder**, then
   **Credits · Markdown**. Mimikit preserves the folders automatically.
4. Look for **Required files · 2**. Both `Crate.mtl` and `textures/cedar.png` should appear under the model.
   Expand **Credits · Markdown** below the list to check the attribution, then choose **Copy · 3**.

<img src="first-export/dependencies.webp" width="600" alt="Copy preview with Crate.obj selected, Crate.mtl and textures/cedar.png required, and three files ready to copy">

If a required file is missing, check its name and relative path on disk, then rescan the imported folder and
reopen **Copy**. Mimikit skips external URLs. For a local `.gltf` model, also check the listed buffers and images.

## 4. Check the project copy

Open the new **Mimikit export** folder in your project. The three files should have the same layout as the
originals. **CREDITS.md** is an extra file, so it isn't included in the count of three. Keep the sample's
[license text](../LICENSE) with it if you share the sample.

Open the **exported** `Crate.obj` in your 3D viewer. To check it in Mimikit, import the export folder separately
and open the model from that folder. If the crate is plain white, check the path from the material to the texture.

In **Projects**, select the destination and open **History**. Expand a file and choose **Compare with export**.
Immediately after copying, both **Original** and **Project copy** should say **Matches export**.

To regenerate credits, choose **Review exported files**, check the paths and choose **Credits**. This preview uses
the current library records. Resolve any **Unresolved · verify before use** entries before sharing the credits.
Choose **Markdown** or **Plain text**, then **Save credits**.

<img src="first-export/credits.webp" width="560" alt="Project credits list all three crate files together under the sample's MIT attribution">

## If a file moves

| What changed while Mimikit was closed | What to do |
| --- | --- |
| A file moved or changed name inside one imported folder | Use **Rescan** beside that folder. When Mimikit can identify a unique match, its tags and notes follow it. |
| Two identical copies make a move ambiguous | Open **Missing files** under **Folders**. Find the old path, choose **Relink**, search for the new path and select the correct indexed file. Choose **Relink** again and check the restored note. If unsure, leave the record for later. |
| The whole imported folder moved or its drive disconnected | Use **Locate** beside the unavailable folder, or reconnect the drive and rescan. |
| The project moved | Use [Locate moved project](project-workspaces.md#move-or-unregister-a-project) to reconnect its shortlist and receipts. |

Choose an unedited replacement when relinking. **Forget** permanently discards the missing record and its saved
metadata. Use it only when you no longer need that history.
