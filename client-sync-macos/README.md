# Presentation Mac sync

The last hop of the pipeline. The converter uploads each deployment to Google Drive as a timestamped folder of `.pro` files; Google Drive for desktop mirrors that folder onto the presentation Mac, and a cron job stages the newest version of every changed song into a pending folder every minute. ProPresenter 22 does not pick up files dropped into a library folder, so an operator imports the pending songs, and the next run reads the ProPresenter workspace database to clear every song whose new version is in the library. [ADR 0001](../docs/adr/0001-verify-imports-by-uuid.md) explains why the import is manual and how it is checked.

```
My Drive/PP7 Generated songs/      ~/Documents/pp7/sync/pending/        ProPresenter 22
├── 2024-04-09-17:18:05/           ├── Song A.pro                       Cantece (nu modifica manual)
│   ├── Song A.pro   ──────┐       └── Song B.pro  ← newest wins        ├── Song A
│   ├── Song B.pro         ├─ copy ─▶      │                            └── Song B
│   └── manifest.json      │               └── File → Import → File…, overwrite ─▶
└── 2024-04-10-08:02:11/   │
    └── Song B.pro   ──────┘       cleared once workspace-v1.sqlite3 shows the import
```

| File                                                                     | Role                                                                                                                                     |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [`template/sync-via-gdrive.sh`](template/sync-via-gdrive.sh)             | Entry point: finds a working `python3` (cron has a minimal `PATH`) and runs the engine with the same options.                            |
| [`template/sync-via-gdrive.py`](template/sync-via-gdrive.py)             | Engine (Python 3 standard library): stages songs, keeps the state, reads the workspace database read-only, and appends a run to the log. |
| [`template/run_sync_every_minute.sh`](template/run_sync_every_minute.sh) | Cron entry point: creates the folders, picks this month's log file and calls the sync script.                                            |
| [`template/sync-via-gdrive.test.sh`](template/sync-via-gdrive.test.sh)   | Runs the sync against throwaway folders and synthetic workspace databases; `npm run test:sync-script`.                                   |
| [`bes/`](bes/)                                                           | The wrapper and crontab line used on the BES presentation Mac.                                                                           |

## Install

1. Copy `sync-via-gdrive.sh` and `sync-via-gdrive.py` from `template/`, and `bes/bes_run_sync_every_minute.sh` as `run_sync_every_minute.sh`, into `~/Documents/pp7/sync/`. Make them executable with `chmod +x *.sh *.py`.

2. Check that cron finds a Python 3 with `sqlite3`: `env -i /bin/bash -c "python3 -c 'import sqlite3'"` must exit without an error. The first `python3` on a new Mac asks to install the Command Line Tools; accept it. To use another Python, add `export PYTHON_BIN=/path/to/python3` to `run_sync_every_minute.sh`.

3. Grant `cron` Full Disk Access, otherwise it fails with `Operation not permitted`: open System Settings → Privacy & Security → Full Disk Access, press `+`, press `⌘⇧G`, and add `/usr/sbin/cron` ([background](https://apple.stackexchange.com/questions/378553/crontab-operation-not-permitted)).

4. Run `crontab -e` and add:

   ```bash
   * * * * * ~/Documents/pp7/sync/run_sync_every_minute.sh > ~/Documents/pp7/sync/cron_run.log 2>&1
   ```

Each run appends to `~/Documents/pp7/sync/log/<YYYY-MM>-sync-log.txt`, so a new log file starts every month. `cron_run.log` only holds the output of the latest run and is empty when the run had no error.

## Import the pending songs

Overwriting needs ProPresenter 22.2 or later. ProPresenter 22.1 always adds a numbered copy such as `<song>-1`, and playlists keep the old version. According to the [22.2 release notes](https://www.renewedvision.com/propresenter/download), an overwrite applies everywhere the song is used. Try it with one song that is in a playlist before you import many.

1. Once per Mac: in ProPresenter's Import settings, turn off `Automatically keep presentations with the same name`.
2. Select the `Cantece (nu modifica manual)` library and choose File → Import → File….
3. Select every `.pro` file in `~/Documents/pp7/sync/pending/`, import it, and choose to overwrite the existing presentations.
4. Within a minute, the sync logs `Verified: <song>.pro` and removes each imported song from `pending/`.

A song stays in `pending/` while the log reports it as:

| Status      | Meaning and fix                                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MISSING`   | The library has no presentation with this title. Import it into `Cantece (nu modifica manual)`.                                                                                                 |
| `OUTDATED`  | The library still has another version. Import the song and overwrite it.                                                                                                                        |
| `DUPLICATE` | The new version is only in a numbered copy such as `<song>-1`; the original and its playlists have the old one. Import again and overwrite the original. Delete the copy only after `Verified`. |
| `REJECTED`  | `--verify-cmd` failed, or the file has no UUIDs to compare. The log has the reason. Fix it, or check the song in ProPresenter and run the acknowledgement below.                                |

After you check the song in ProPresenter, acknowledge it by title or ID. The optional `--sha256` prefix and `--deployment` avoid clearing a newer revision:

```bash
~/Documents/pp7/sync/sync-via-gdrive.sh -o ~/Documents/pp7/sync/pending --state-dir ~/Documents/pp7/sync/state \
  -l ~/Documents/pp7/sync/log/manual.txt --ack "<song title>" --sha256 "<prefix>" --deployment "<timestamp>"
```

To check one song directly: `sync-via-gdrive.sh --verify-only --workspace-db <db> --pro-file "<file>.pro"`. It exits `0` for `VERIFIED`, `10` for `DUPLICATE`, `11` for `OUTDATED`, `12` for `MISSING`, and `1` on an error.

## Behavior worth knowing

- Deployment folders are processed in name order, which is chronological, so when several deployments are waiting (the Mac was off for a week), the newest version of a song is the one that is staged. Only folders named `YYYY-MM-DD-HH:MM:SS` count; other folders are logged and ignored. A late-arriving older folder never replaces a newer version, also when the song was renamed (songs are matched by the ID in `manifest.json`).

- Google Drive is never changed: `.pro` files are copied, and `manifest.json` and `songsToBeDeleted.json` stay where they are. Every staged song is also kept in `state/staged/<deployment>/`, and a pending file deleted by mistake is restored on the next run.

- Verification is read-only. The sync opens `workspace-v1.sqlite3` with SQLite's read-only mode and reads only the `workspace_streams` table (`presentation_search` holds stale paths). It finds the only workspace under `~/Library/Application Support/RenewedVision/ProPresenter/Workspaces`; when there are several, it logs every candidate and verifies nothing until you set `PP7_WORKSPACE_DB` in `run_sync_every_minute.sh` to one of them. Titles match like ProPresenter does: Unicode-composed (NFC) and lowercase.

- Verification compares UUIDs. The converter gives every slide a new UUID on each conversion, so the library holds the staged version only when it contains that file's UUIDs. The time of the last save is not used, because applying a theme saves every song. Slide text is not compared, so a later edit in ProPresenter goes unnoticed. For a deeper check, pass `--verify-cmd <command>`: the sync calls it with the staged file, the database, the library and the title, and keeps the song pending unless it exits `0`.

- While ProPresenter is closed, its database cannot be read. Songs are still staged; the sync logs `Waiting: ProPresenter is closed` once and checks the imports when it is open again.

- Runs never overlap: a run that starts while another holds `state/sync.lock` logs `Skipped: another sync run is active` and exits. The lock is released when its run ends or is killed.

- The latest full `manifest.json` removes deleted songs from `pending/`, even if that deployment has no `.pro` files. Library deletions are manual. When a song is removed or renamed upstream, the deployment's `songsToBeDeleted.json` lists the old `.txt` file names. The sync log names every old title that is still in the library: `Old title: "<old>" is now "<new>"`, or `was removed from the song library`. Point playlists to the new song first, then delete the old presentation by hand. Automating this is deliberately left out, because a wrong match would remove a song from a live library.
