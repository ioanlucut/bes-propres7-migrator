# JSON deploy runbook

How to rehearse, start and undo a future switch of the BES deploy from `convert:remote`, which reads `.txt` files, to the [deploy command](deploy-command.md), which reads a JSON bundle.

**The switch has not happened.** Production still runs the text route at the commit pinned in [`deploy_to_gdrive.yml`](https://github.com/ioanlucut/bes-lyrics/blob/main/.github/workflows/deploy_to_gdrive.yml). Nothing on this page approves a live test, a release or a change of that pin.

## Before asking for approval

1. Run all checks of this repository, including `test:corpus` and [`test:interchange`](../interchange-oracle/README.md), on the exact commit that would be pinned. The Windows sync job of its CI run must pass too.
2. Check that `deploy/propresenter.json` in `bes-lyrics` has the same settings as [`runner.ts`](../runner.ts).
3. With explicit approval, validate the import on an isolated ProPresenter 22.2 or later, with a copy of the library and not on the presentation Mac: overwrite one song that is in a playlist, and check its slides, arrangement, macro and playlist entry. No offline check covers this.
4. Get a separate, explicit approval for the switch itself.

## Rehearse offline

[`test:interchange`](../interchange-oracle/README.md) is the rehearsal. In a temporary folder, which it always deletes, it builds the library with both routes and switches in both directions: the JSON route continues from a text release, and the text route continues from a JSON release. It contacts neither Google Drive nor a presentation computer, and only `npm ci` uses the network.

It needs Node.js 24, `python3`, a clean checkout of this repository at the commit to be approved, after `npm ci`, and a complete, trusted clone of `bes-lyrics`. The commits are fixed in [`run.ts`](../interchange-oracle/run.ts):

| Part                          | Commit                                     |
| ----------------------------- | ------------------------------------------ |
| JSON converter                | `HEAD` of this checkout                    |
| Text converter, as production | `ebe53cf9df08ae9d1b7fb285724a6becbf456340` |
| Exporter and settings         | `be318b4d4b4f827b18761ca64dddd8e600fcf1b9` |
| Songs, 26 December 2026       | `e3f17db738937bc329ae5434e139080de0cc4cf3` |
| Mac sync script               | `17c57e6a3fc0928c850b924eb3a4e75fc00f1f6c` |

Run this in the checkout. Set `LYRICS_REPO` first if the clone is not next to it:

```bash
lyrics_repo="$(cd "${LYRICS_REPO:-../bes-lyrics}" && pwd)" &&
  report="$(mktemp -d)/report.json" &&
  npm run test:interchange -- --lyrics "$lyrics_repo" --report "$report" &&
  node -p 'const { passed, commits, switches } = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); ({ passed, candidate: commits.candidate, switches })' "$report"
```

The rehearsal passed only if the whole command exits with `0` and the summary at the end shows:

- `passed: true`, and the approved commit as `candidate`;
- four switches without mismatches, whose `stagedSongs` are `0`, `1`, `0` and `1`: in each direction, the unchanged library ships nothing and one edited song ships only that song.

If a step fails, there is no report, and the console names only the step. If a comparison fails, the report has `passed: false` and lists the mismatches. Neither names songs.

The result says nothing about a real upload, about songs newer than the pinned ones, or about what production would ship next, which depends on the last manifest in Drive.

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

Every step below that changes Drive, the workflow or a presentation computer needs explicit approval first. None of them was tried on the real Drive; the offline check only covers a retry whose failed folder is already outside the root. **Stop and ask whenever a step is ambiguous or a check does not match.**

1. Stop further runs, including pushes to `verified/`, and the sync on every presentation computer. Wait for a running job to end.
2. Write down the failed run's `bes-lyrics` commit, converter pin and "deploy all" setting. The retry must use the same ones.
3. Look for a folder of the failed run in the deployment root. The log of the deploy command names neither the folder nor its content, so use these facts instead:
   - The folder name is the time when the converter started. In `Europe/Bucharest`, it must be within the time window of the deploy step, not of the whole job. GitHub shows log times in UTC.
   - The creation time that Drive reports must be in the same window.
   - A `manifest.json` in it must have the folder name as `updatedOn`, and exactly the inventory that `export:propresenter` gives for the recorded commit.

   Read every result page, include the trash, and write down the folder ID. If more than one folder fits, or one fits only partly, stop. Without a `manifest.json`, the two times are the only evidence, so have a second person confirm the folder.

4. If a folder was found, move it by its ID, without deleting it, into a quarantine folder that is outside the deployment root and that no computer syncs. If it is certain that the run created no folder, skip this step.
5. Repeat the exact read-only query of `getExistingFoldersFromRoot` with the same account, without adding a filter for the trash. A failed folder must be absent from the result.
6. In the first page of that result, which is all that the converter reads, find the folder whose name is closest in time to the retry. This is not always the newest one. It must be the last good release, occur once, and hold exactly one readable `manifest.json`. If it is not on the first page, stop.

   An empty result makes the retry a first release that ships every song. That is only right if there never was a good release; otherwise stop.

7. On each stopped presentation computer, note which songs of the failed folder are already pending or imported. Do not start its sync for this.
8. Get approval for the retry and start one run. Then do the Drive checks, 1 to 3, of the [operator checks](#operator-checks-after-an-approved-release), while the sync is still stopped.
9. Only if they pass, get approval to start the sync again, and then do check 4. The retry converted its songs again with new UUIDs, so a song that was imported from the failed folder is pending again and must be imported once more.

A run with "deploy all" does not compare with any folder, so it also works after a failure, but it ships every song and **no removal list**. Use it only if the failed run used it, or as a separately approved decision. Then compare the inventories of the last good release and the new one by hand, and handle every renamed or removed song on the presentation computers yourself.

## Switch back

1. Stop further runs, and [recover](#recover-from-a-failed-release) first if the last one failed.
2. Restore the previous version of `deploy_to_gdrive.yml` as a whole, and `ebe53cf9df08ae9d1b7fb285724a6becbf456340` in the four places of the pin.
3. [Rehearse](#rehearse-offline) again if this repository changed since the last rehearsal; it covers the switch back. Then get approval for the next run.

Leave the folders in Drive. Both routes write the same manifest format, so the text route continues from a JSON release and ships only later changes. Songs that were already released are not converted again; "deploy all" would do that for the whole library.

## Known limitations

- **Pinned songs:** the offline checks use the song library of 26 December 2026. A later song can still fail; the exporter checks each new library.
- **Not proven:** a real Drive upload, a real sync through Google Drive for desktop, and an import, overwrite or playlist in ProPresenter. The offline Mac check treats the generated file itself as the imported song, while ProPresenter stores a compressed snapshot.
- **Settings and year:** only IDs, hashes and file names decide what ships. A changed setting, or the new year in the CCLI data and category, reaches unchanged songs only with "deploy all". A change of `deploy/` alone does not trigger the workflow.
- **Closest folder:** a run compares with the folder closest in time, not strictly the newest, and reads only the first result page of Drive, which has up to 100 folders. With more folders, the last release may be missing from that page.
- **Parallel runs:** nothing prevents two runs from overlapping and comparing with the same folder. Start one at a time.
- **Reused names:** when a song takes the name of a deleted one, `songsToBeDeleted.json` lists a name that the same release ships. Do not delete that presentation.
- **Windows:** its sync only copies `.pro` files and is not part of the interchange check; CI tests it separately.
