# JSON deploy runbook

How to rehearse, start and undo a future switch of the BES deploy from `convert:remote`, which reads `.txt` files, to the [deploy command](deploy-command.md), which reads a JSON bundle.

**The switch has not happened.** Production still runs the text route at the commit pinned in [`deploy_to_gdrive.yml`](https://github.com/ioanlucut/bes-lyrics/blob/main/.github/workflows/deploy_to_gdrive.yml). Nothing on this page approves a live test, a release or a change of that pin.

## Before asking for approval

1. Run all checks of this repository, including `test:corpus` and [`test:interchange`](../interchange-oracle/README.md), on the exact commit that would be pinned. The Windows sync job of its CI run must pass too.
2. Check that `deploy/propresenter.json` in `bes-lyrics` has the same settings as [`runner.ts`](../runner.ts).
3. With explicit approval, validate the import on an isolated ProPresenter 22.2 or later, with a copy of the library and not on the presentation Mac: overwrite one song that is in a playlist, and check its slides, arrangement, macro and playlist entry. No offline check covers this.
4. Get a separate, explicit approval for the switch itself.

## Rehearse offline

This runs both routes in temporary copies and needs no Drive access: the previous release is built locally with the converter that production runs. Only `npm ci` uses the network. Start a separate `bash` with Node.js 24 in a clean checkout of this repository, at the commit to be pinned, and paste one block after another. The song library is expected next to it; otherwise set `LYRICS_REPO` to its absolute path first.

```bash
set -uo pipefail
lyrics="${LYRICS_REPO:-$PWD/../bes-lyrics}"
songs_commit=be318b4d4b4f827b18761ca64dddd8e600fcf1b9
text_commit=ebe53cf9df08ae9d1b7fb285724a6becbf456340
json_commit="$(git rev-parse HEAD)"
work="$(mktemp -d)"
mkdir "$work/lyrics" "$work/text" "$work/json" "$work/home"
mkdir "$work/out-text" "$work/out-to-json" "$work/out-to-text"

# Without the settings and credentials of this shell. The log names songs.
clean() {
  env -i PATH="$PATH" HOME="$work/home" TMPDIR="${TMPDIR:-/tmp}" \
    TZ=Europe/Bucharest LANG=C.UTF-8 LC_ALL=C.UTF-8 \
    CONNECT_TO_G_DRIVE=false "$@" >> "$work/private.log" 2>&1
}
extract() { GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL='' git -C "$1" archive "$2" | tar -xf - -C "$3"; }
newest() { find "$1" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1; }
ships_nothing() { [ "$(ls "$(newest "$1")")" = manifest.json ] && echo 'OK: only a manifest'; }

extract "$lyrics" "$songs_commit" "$work/lyrics" && echo 'OK: songs'
extract "$PWD" "$text_commit" "$work/text" && echo 'OK: text converter'
extract "$PWD" "$json_commit" "$work/json" && echo 'OK: JSON converter'
for project in lyrics text json; do
  (cd "$work/$project" && clean npm ci --ignore-scripts) && echo "OK: installed $project"
done
```

Build the previous release with the text route, then switch to the JSON route:

```bash
(cd "$work/text" && clean env LOCAL_SOURCE_DIR="$work/lyrics/verified" \
  LOCAL_OUT_DIR="$work/out-text" npm run convert:local) && echo 'OK: text release'
(cd "$work/lyrics" && clean npm run export:propresenter -- \
  --output "$work/bundle.json") && echo 'OK: export'

cp -R "$(newest "$work/out-text")" "$work/out-to-json/"
sleep 1 # Folder names have seconds and must differ.
(cd "$work/json" && clean npm run deploy -- --input "$work/bundle.json" \
  --config "$work/lyrics/deploy/propresenter.json" \
  --out-dir "$work/out-to-json" --target local) && ships_nothing "$work/out-to-json"
```

Switch back. The text route must continue from the folder that the JSON route just wrote, so it gets a new output folder with only that one:

```bash
cp -R "$(newest "$work/out-to-json")" "$work/out-to-text/"
sleep 1
(cd "$work/text" && clean env LOCAL_SOURCE_DIR="$work/lyrics/verified" \
  LOCAL_OUT_DIR="$work/out-to-text" npm run convert:local) && ships_nothing "$work/out-to-text"
```

Every line must start with `OK`, and each switch must ship only a manifest. [`test:interchange`](../interchange-oracle/README.md) also compares the content and rehearses an edited song. When a step prints no `OK`, read `$work/private.log`; it can name songs, so do not share it. Delete everything at the end, also after a failure:

```bash
rm -rf "$work"
```

`songs_commit` is the library of 29 December 2026, whose songs equal those of 26 December 2026 that the oracles use. Neither the rehearsal nor the oracles follow newer songs by themselves, and this rehearsal does not show what production would ship: that depends on the manifest in Drive.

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

An upload is not atomic, is not retried, and leaves its folder in Drive. **Do not just run it again:**

| Drive after the failure            | A plain new run…                                              |
| ---------------------------------- | ------------------------------------------------------------- |
| No new folder                      | compares with the previous release, as intended               |
| A folder with `manifest.json`      | succeeds but ships nothing, so the missing songs stay missing |
| A folder without a `manifest.json` | fails, because it compares with this folder                   |

**Moving the folder to the trash is not enough.** The [query for previous releases](../src/gDriveService.ts) does not exclude trashed files, so a trashed folder can still be the one that the next run compares with.

Every step below that changes Drive, the workflow or the Mac needs explicit approval first. The offline check covers only a folder that is already outside the root; none of these steps was tried on the real Drive.

1. Stop further runs, including pushes to `verified/`, and the sync on every presentation computer. Wait for a running job to end.
2. Write down the failed run's `bes-lyrics` commit, converter pin and "deploy all" setting. The retry must use the same ones.
3. Identify the failed folder by its ID: its name is the start time of the failed run in `Europe/Bucharest`, and its creation time and content match the log of that run. Stop if more than one folder fits.
4. Move that folder, without deleting it, into a quarantine folder that is outside the deployment root and that no computer syncs.
5. Repeat the exact read-only query of `getExistingFoldersFromRoot` with the same account, without adding a filter for the trash. The failed folder must be absent from the result.
6. In the same result, find the folder whose name is closest in time to the retry. This is not always the newest one. It must be the last good release, occur once, and hold exactly one readable `manifest.json`. The converter reads only the first result page, so stop if there is a `nextPageToken` and the last good release is not on the first page.
7. Check each presentation computer for songs of the failed folder that are already pending or imported, and note them. The retry converts them again with new UUIDs, so an imported one has to be imported once more.
8. Get approval for the retry, then start one run and do the [operator checks](#operator-checks-after-an-approved-release). Restart the sync afterwards.

A run with "deploy all" does not compare with any folder, so it also works after a failure, but it ships every song and **no removal list**. Use it only if the failed run used it, or as a separately approved decision. Then compare the inventories of the last good release and the new one by hand, and handle every renamed or removed song on the presentation computers yourself.

## Switch back

1. Stop further runs, and [recover](#recover-from-a-failed-release) first if the last one failed.
2. Restore the previous version of `deploy_to_gdrive.yml` as a whole, and `ebe53cf9df08ae9d1b7fb285724a6becbf456340` in the four places of the pin.
3. [Rehearse](#rehearse-offline) the switch back, then get approval for the next run.

Leave the folders in Drive. Both routes write the same manifest format, so the text route continues from a JSON release and ships only later changes. Songs that were already released are not converted again; "deploy all" would do that for the whole library.

## Known limitations

- **Pinned songs:** the offline checks use the song library of 26 December 2026. A later song can still fail; the exporter checks each new library.
- **Not proven:** a real Drive upload, a real sync through Google Drive for desktop, and an import, overwrite or playlist in ProPresenter. The offline Mac check treats the generated file itself as the imported song, while ProPresenter stores a compressed snapshot.
- **Settings and year:** only IDs, hashes and file names decide what ships. A changed setting, or the new year in the CCLI data and category, reaches unchanged songs only with "deploy all". A change of `deploy/` alone does not trigger the workflow.
- **Closest folder:** a run compares with the folder closest in time, not strictly the newest, and reads only the first result page of Drive, which has up to 100 folders. With more folders, the last release may be missing from that page.
- **Parallel runs:** nothing prevents two runs from overlapping and comparing with the same folder. Start one at a time.
- **Reused names:** when a song takes the name of a deleted one, `songsToBeDeleted.json` lists a name that the same release ships. Do not delete that presentation.
- **Windows:** its sync only copies `.pro` files and is not part of the interchange check; CI tests it separately.
