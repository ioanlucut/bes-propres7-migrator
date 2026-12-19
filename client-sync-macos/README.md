# Presentation Mac sync

The last hop of the pipeline. The converter uploads each deployment to Google Drive as a timestamped folder of `.pro` files; Google Drive for desktop mirrors that folder onto the presentation Mac, and a cron job stages the newest version of every changed song into a pending folder every minute. ProPresenter 22 does not pick up files dropped into a library folder, so an operator imports the pending songs, and the next run reads the ProPresenter workspace database to clear every song that the import replaced.

```
My Drive/PP7 Generated songs/      ~/Documents/pp7/sync/pending/        ProPresenter 22
├── 2024-04-09-17:18:05/           ├── Song A.pro                       Cantece (nu modifica manual)
│   ├── Song A.pro   ──────┐       └── Song B.pro  ← newest wins        ├── Song A
│   ├── Song B.pro         ├─ copy ─▶      │                            └── Song B
│   └── manifest.json      │               └── File → Import → File…, Replace ──▶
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

1. In ProPresenter, select the `Cantece (nu modifica manual)` library and choose File → Import → File….
2. Select every `.pro` file in `~/Documents/pp7/sync/pending/` and import it. When ProPresenter asks about existing presentations, choose `Replace`.
3. Within a minute, the sync logs `Verified: <song>.pro` and removes each imported song from `pending/`.

A song stays in `pending/` while the log reports it as:

| Status      | Meaning and fix                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MISSING`   | The library has no presentation with this title. Import it into `Cantece (nu modifica manual)`.                                                                          |
| `OUTDATED`  | The presentation was not changed since the song was staged. Import it again with `Replace`.                                                                              |
| `DUPLICATE` | ProPresenter created a numbered copy such as `<song>-1` or `<song>-1-1` instead of replacing. Delete the copies, then import again with `Replace`.                       |
| `AMBIGUOUS` | A newer revision arrived before the older one was imported, so the workspace may hold the older one. Check the song in ProPresenter, then run the acknowledgement below. |
| `REJECTED`  | `--verify-cmd` failed. Check the log for the reason, fix the problem, then run the sync again.                                                                           |

After you check the song in ProPresenter, acknowledge it by title or ID. Copy the optional `--sha256` prefix and `--deployment` from the `AMBIGUOUS` log entry to avoid clearing a newer revision:

```bash
~/Documents/pp7/sync/sync-via-gdrive.sh -o ~/Documents/pp7/sync/pending --state-dir ~/Documents/pp7/sync/state \
  -l ~/Documents/pp7/sync/log/manual.txt --ack "<song title>" --sha256 "<prefix>" --deployment "<timestamp>"
```

To check one song directly: `sync-via-gdrive.sh --verify-only --workspace-db <db> --song "<title>" --staged-at-ms 0`. It exits `0` for `VERIFIED`, `10` for `DUPLICATE`, `11` for `OUTDATED`, `12` for `MISSING`, and `1` on an error.

## Behavior worth knowing

- Deployment folders are processed in name order, which is chronological, so when several deployments are waiting (the Mac was off for a week), the newest version of a song is the one that is staged. Only folders named `YYYY-MM-DD-HH:MM:SS` count; other folders are logged and ignored. A late-arriving older folder never replaces a newer version, also when the song was renamed (songs are matched by the ID in `manifest.json`).

- Google Drive is never changed: `.pro` files are copied, and `manifest.json` and `songsToBeDeleted.json` stay where they are. Every staged song is also kept in `state/staged/<deployment>/`, and a pending file deleted by mistake is restored on the next run.

- Verification is read-only. The sync opens `workspace-v1.sqlite3` with SQLite's read-only mode and reads only the `workspace_streams` table (`presentation_search` holds stale paths). It finds the only workspace under `~/Library/Application Support/RenewedVision/ProPresenter/Workspaces`; when there are several, it logs every candidate and verifies nothing until you set `PP7_WORKSPACE_DB` in `run_sync_every_minute.sh` to one of them. Titles match like ProPresenter does: Unicode-composed (NFC) and lowercase.

- Verification proves that the library has the title, that it changed after the song was staged, and that no numbered copy appeared. It does not compare slide text. For a deeper check, pass `--verify-cmd <command>`: the sync calls it with the staged file, the database, the library and the title, and keeps the song pending unless it exits `0`.

- Runs never overlap: a run that starts while another holds `state/sync.lock` logs `Skipped: another sync run is active` and exits. The lock is released when its run ends or is killed.

- The latest full `manifest.json` removes deleted songs from `pending/`, even if that deployment has no `.pro` files. Library deletions are manual. When a song is removed or renamed upstream, the deployment's `songsToBeDeleted.json` lists the old `.txt` file names; delete the matching presentations from the library by hand. Automating this is deliberately left out, because a wrong match would remove a song from a live library.
