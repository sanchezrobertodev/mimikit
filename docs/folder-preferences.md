# Folder settings and library backups

Pinning a folder or changing its appearance saves a shortcut in the library. The files in that folder are never changed or counted twice. Resetting the appearance keeps the pin. Unpinning keeps the appearance.

A library backup includes the folder identities, appearance, pin order and first recorded dates. Removing a root forgets its folder settings. Adding it again creates new identities. Restoring an older backup restores the settings in that copy. UI preferences such as the sidebar width stay on the device.

- A confirmed rename while Mimikit is watching carries settings to the new path. A root relink explicitly associates the same relative folders at the new location.
- An unplugged root keeps its shortcuts. Missing or replaced folders never inherit a pin by matching only a name. When a move happens offline Mimikit may be unable to verify the new location. Pin the new folder explicitly.
- Assets already in the library before 1.2 have an unknown first observation date. A rescan keeps the recorded date when available.

Schema 12 adds the folder table and a nullable first observation time. To return to 1.1.0, preserve the current library and restore the automatic schema 11 copy made before upgrading.

## Return to a location

Use **Back** or **Forward** in the header, or press Alt+Left or Alt+Right. Inside a ZIP, these keys move between archive pages. After closing it, Forward can reopen your last location if the ZIP is still the same version.

Open **Recently visited** to jump to an earlier location. **Clear history** clears both navigation stacks and the recent folder list. Pins and appearance stay unchanged.

Each stack holds up to 24 locations. The session keeps recent views, filters, sort order and up to 128 selected files per location. Only the option to resume your workspace saves the full navigation history between launches. It stays on this device, separate from backups.
