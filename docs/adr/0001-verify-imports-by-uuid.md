# Keep ProPresenter imports manual and verify them by UUID

Date: 2026-12-26

ProPresenter 22 keeps its library in a database and ignores files dropped into the old library folders. We stage new songs in a pending folder, an operator imports them, and the sync clears a song only when the library title contains the UUIDs of the staged file. The converter creates new UUIDs on every conversion, so they identify one version of a song.

## Why

The first version of the sync trusted the time a song was last saved. The import of 24 December 2026 showed that this is not enough:

- ProPresenter 22.1 imported 82 updated songs as numbered copies (`<song>-1`). The originals, and the playlists that used them, kept the old lyrics.
- Almost the whole library was saved again within the hour. Every old song then looked newer than its staged file, so deleting a `-1` copy, which held the new version, would have marked the old song as verified.
- The database cannot be opened read-only while ProPresenter is closed, which logged an error every minute.

On that library, an imported song held 94–100% of its file's UUIDs and an old version at most 5%. The sync requires 50%.

## Considered options

- **Last-saved time**: we did this and dropped it, for the reasons above.
- **Comparing slide text**: the database stores songs in an undocumented compressed format, so text cannot be read reliably. UUIDs can.
- **Stable UUIDs per song**: this might help ProPresenter match songs, but the check could no longer tell versions apart.
- **Writing to the database**: a mistake could damage a live library, and a ProPresenter update can change the format.
- **Importing automatically**: songs could change during a service.

## Consequences

- Changing the converter to reuse UUIDs breaks verification.
- Overwriting needs ProPresenter 22.2, a beta at the time of writing. We have not tested yet that playlists keep working after an overwrite.
- Edits made in ProPresenter after an import are not detected.
- Old titles are logged with their new name, and people delete them.
