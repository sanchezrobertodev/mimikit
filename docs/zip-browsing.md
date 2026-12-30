# Find and use files inside ZIP packs

Import the folder containing your ZIP. Double-click the ZIP or select it and press **Enter**.
Browse folders and preview PNG, JPEG and WebP images, Markdown, tables, data and
source files without unpacking the archive. Text previews accept UTF-8 files up to
1 MiB. Document links stay inside the ZIP. If more than one entry has the same name,
select the file directly. Use Back to return to your previous selection.

If you can't remember which ZIP contains a file, choose **Inside ZIPs** in search. Search
by name, folder or type and select a match to open its folder. Results can be incomplete
while indexing runs or a drive is disconnected. You can cancel, retry or rebuild the index
from the search panel.

## Extract a selection

1. Check the files you want, including any textures, material files or license documents.
   Selections can span folders within the same ZIP.
2. Choose **Review extraction**. Confirm the destination inside your library, the required
   space and the files that will be skipped. Mimikit keeps subfolders and leaves existing
   files alone. Choose another destination if you want both versions.
3. Turn on **Review as a pack** if you want to keep attribution with these files.
   Extract the selection. If you cancel, completed files stay in the destination.

Open the extracted files from the library to [copy them into a project](first-export.md).
To find the destination on disk, right-click its sidebar folder and choose **Show in folder**.

## Keep credits with the files

Review the suggested details now or return to the pending review under **Packs**.
Mimikit checks the extracted files before saving the pack. If files are still being indexed,
wait for the scan or rescan the destination. Discarding a review keeps the files.

Check the original license before marking it reviewed. A suggested license is never
automatically approved. Private purchase notes stay out of credits and project exports.
They are plain text in the library and its backups.

## When a file is unavailable

Mimikit reads stored and Deflate-compressed ZIP entries. Encrypted files, nested archives,
links and unsafe paths are skipped. Some files can be extracted even when no preview is
available. For a changed archive, reopen it and review the selection again.

Select up to 512 files and 2 GiB per extraction. Each file can expand to at most 512 MiB.
Other limits apply to very large archives and unusually high compression ratios.
