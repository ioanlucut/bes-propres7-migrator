# JSON deploy runbook

How to rehearse, start and undo a future switch of the BES deploy from `convert:remote`, which reads `.txt` files, to the [deploy command](deploy-command.md), which reads a JSON bundle.

**The switch has not happened.** Production still runs the text route at the commit pinned in [`deploy_to_gdrive.yml`](https://github.com/ioanlucut/bes-lyrics/blob/main/.github/workflows/deploy_to_gdrive.yml). Nothing on this page approves a live test, a release or a change of that pin.

## Before asking for approval

1. Run all checks of this repository, including `test:corpus` and [`test:interchange`](../interchange-oracle/README.md), on the exact commit that would be pinned. The Windows sync job of its CI run must pass too.
2. Check that `deploy/propresenter.json` in `bes-lyrics` has the same settings as [`runner.ts`](../runner.ts).
3. With explicit approval, validate the import on an isolated ProPresenter 22.2 or later, with a copy of the library and not on the presentation Mac: overwrite one song that is in a playlist, and check its slides, arrangement, macro and playlist entry. No offline check covers this.
4. Get a separate, explicit approval for the switch itself.

## Rehearse offline

This shows what a release would ship, without Google Drive. Use Node.js 24, a full checkout of each repository after `npm ci`, and new folders:

```bash
export TZ=Europe/Bucharest LANG=C.UTF-8 LC_ALL=C.UTF-8
work="$(mktemp -d)"
mkdir "$work/json" "$work/text"

# In bes-lyrics
npm run export:propresenter -- --output "$work/bundle.json"
```

Download only `manifest.json` of the newest production folder and put it into a folder with the same name in both outputs, such as `$work/json/2024-04-09-17:18:05/manifest.json`. Then:

```bash
# In bes-propres7-migrator, at the commit to be pinned
npm run deploy -- --input "$work/bundle.json" \
  --config <absolute-path-of-bes-lyrics>/deploy/propresenter.json \
  --out-dir "$work/json" --target local

# In another checkout, at the commit that production runs
CONNECT_TO_G_DRIVE=false LOCAL_SOURCE_DIR=<absolute-path-of-bes-lyrics>/verified \
  LOCAL_OUT_DIR="$work/text" npm run convert:local
```

Both new folders must hold the same `inventory` and the same `.pro` names, and only a `manifest.json` when nothing changed since the last deploy. The `.pro` bytes differ, because every conversion creates new UUIDs. Delete `$work` afterwards; it holds the songs.

To rehearse the switch back, copy the new folder of `$work/json` into a new, empty `LOCAL_OUT_DIR` and run the second command again: it must only write a `manifest.json`.

## Proposed workflow change

Only a proposal, for one reviewed pull request in `bes-lyrics`:

- Check out all of `bes-lyrics` instead of only `verified`, because the exporter needs its code, `package-lock.json`, `tsconfig.json` and `deploy/propresenter.json`.
- Move the converter pin to the approved commit in the [four places](https://github.com/ioanlucut/bes-lyrics/blob/be318b4d4b4f827b18761ca64dddd8e600fcf1b9/docs/architecture.md#the-converter-version) listed there. The ProPresenter preview keeps using `convert:local`, which that commit still has.
- Run `npm ci` in both checkouts, then export to a new file in `${{ runner.temp }}`. These steps get no Drive secrets.
- Replace `npm run convert:remote` with `npm run deploy` and `--target gdrive`, the exported file, the absolute config path, and a new absolute `--out-dir` in `${{ runner.temp }}`.
- Set `TZ=Europe/Bucharest`, `CONNECT_TO_G_DRIVE=true` and `GDRIVE_ROOT_FOLDER_ID` in that step, with the values that [`.env.remote`](../.env.remote) supplies today. The command reads no `.env` file.
- Add `--force-all` only when the `deploy-all` input is `true`. A push has no such input and must stay incremental.
- Keep the trigger on `main` for `verified/**`, the manual trigger, `contents: read`, `persist-credentials: false`, the checkout token and the three OAuth secrets as they are.

The first run after the switch compares with the last text release, so it ships only what changed since then. Do not start with "deploy all": it would put every song into the pending folder for a manual import.

## Operator checks after an approved release

1. The run is green, and Drive has one new folder, or none when nothing changed.
2. The folder has a `manifest.json` with the whole library and, unless it was a full release, a `songsToBeDeleted.json`.
3. The `.pro` files are exactly the new, edited and renamed songs. A full release has one for each song in the manifest.
4. On the presentation Mac, the songs appear in the pending folder and leave it after the [import](../client-sync-macos/README.md#import-the-pending-songs). Nothing deletes a song from the ProPresenter library; remove old titles by hand after pointing playlists to the new song.

## Recover from a failed release

An upload is not atomic, is not retried, and leaves its folder in Drive. **Never just run it again.** Stop further runs first, including pushes to `verified/`, then look at the newest folder:

| Drive after the failure            | A plain new run…                                              | Do this                                                           |
| ---------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| No new folder                      | works                                                         | Fix the cause and run again                                       |
| A folder with `manifest.json`      | succeeds but ships nothing, so the missing songs stay missing | Delete the partial folder and run again, or run with "deploy all" |
| A folder without a `manifest.json` | fails, because it compares with this folder                   | Delete the partial folder and run again, or run with "deploy all" |

Prefer deleting the partial folder: the new run then ships the same songs with their removal list. Check its name against the failed run before you delete it. "Deploy all" also works, but ships every song and has no removal list.

The Mac may already have staged songs from the partial folder. That is safe: the newer folder replaces them in the pending folder.

## Switch back

1. Stop further runs, and [recover](#recover-from-a-failed-release) first if the last one failed.
2. Restore the previous version of `deploy_to_gdrive.yml` as a whole, and `ebe53cf9df08ae9d1b7fb285724a6becbf456340` in the four places of the pin.
3. [Rehearse](#rehearse-offline) with the newest manifest from Drive, then get approval for the next run.

Leave the folders in Drive. Both routes write the same manifest format, so the text route continues from a JSON release and ships only later changes. Songs that were already released are not converted again; "deploy all" would do that for the whole library.

## Known limitations

- **Not proven:** a real Drive upload, a real sync through Google Drive for desktop, and an import, overwrite or playlist in ProPresenter. The offline Mac check treats the generated file itself as the imported song, while ProPresenter stores a compressed snapshot.
- **Settings and year:** only IDs, hashes and file names decide what ships. A changed setting, or the new year in the CCLI data and category, reaches unchanged songs only with "deploy all". A change of `deploy/` alone does not trigger the workflow.
- **Closest folder:** a run compares with the folder closest in time, not strictly the newest, and reads only the first result page of Drive, which has up to 100 folders. With more folders, check that the newest one was used.
- **Parallel runs:** nothing prevents two runs from overlapping and comparing with the same folder. Start one at a time.
- **Reused names:** when a song takes the name of a deleted one, `songsToBeDeleted.json` lists a name that the same release ships. Do not delete that presentation.
- **Windows:** its sync only copies `.pro` files and is not part of the interchange check; CI tests it separately.
