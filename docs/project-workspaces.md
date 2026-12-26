# Project workspaces

For a hands-on example, [copy a textured crate into a project](first-export.md) and check its credits.

Open **Projects** in the sidebar and choose **Add project folder**. Choose the project's root directory. Registering a destination does not import its files, add a library root, or start a background scan. Duplicate cleanup protects files inside registered projects, including projects that overlap a library root.

## Choose and copy files

1. In the library or a collection, select the files you want. Choose **Shortlist**, choose the project, and click **Add to shortlist**. A shortlist records intent. It does not write files.
2. Select the shortlist entries you want to export. Choose **Copy to folder** and check the destination. For glTF and OBJ files, you can include dependencies and review the proposed folder layout. To skip the shortlist, select files in the library, choose **Copy** and select the **Project destination**.
3. Open **History** and expand an export to see the source, original destination and copied fingerprint. **Compare with export** reads both files and checks them separately against the recorded bytes. A receipt alone does not prove the file is still present. If the project copy has changed, review those edits before copying again. Comparison never writes either file.
4. In **Review exported files**, choose the paths to include and open **Credits**. The list shows the latest export for each path. It can include files since moved, removed or edited. Verify the selection and review unresolved licenses before saving. Credits use the current library records.

## Move or unregister a project

After moving a project yourself, choose **Locate moved project** and select the new root. This reconnects the shortlist and receipt history. Mimikit keeps the original destination in the receipt and checks the same relative path in the new location. It does not move files. Unregistering turns off protection and removes the shortcut. Register the same folder again to restore its saved list and receipts.

## Check Godot references

Choose **Review exported files** and **Check Godot references**. This optional local scan requires a project.godot file in the registered directory. It lists exact exported paths declared as external resources in Godot text scenes and resources, alongside the referring files. See the [Godot text scene format](https://docs.godotengine.org/en/stable/engine_details/file_formats/tscn.html).

A declaration can exist even if a game never loads the asset at runtime. No match does not establish that a file is safe to delete. Scripts, UID-only links, binary resources and other engines are outside this check. It skips linked, hidden, ignored, generated and nested project directories. It reads up to 8 MiB per file and 128 MiB in total and stops at 100,000 visited entries or 10,000 matches. A partial result is marked in the dialog.
