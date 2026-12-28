# Architecture

## The pipeline

Four systems hand a song along, and only the middle one is this repository:

```mermaid
flowchart LR
    A["bes-lyrics<br/>verified/*.txt"] -- push to main --> B["GitHub Actions"]
    B -- "npm run convert:remote" --> C["bes-propres7-migrator<br/>parse → protobuf .pro"]
    C -- "only new, changed<br/>or renamed songs" --> D["Google Drive<br/>one folder per deploy"]
    D -- "Drive for desktop" --> E["Presentation Mac"]
    E -- "cron, every minute" --> F["ProPresenter 7 library"]
```

Git is the source of truth and the review step; Google Drive is only a transport that the presentation Mac can reach without any inbound connection, and the Mac never runs the migrator itself.

## Inside the migrator

The migrator is a batch job: it reads every song, decides which ones changed since the last deploy, converts those to `.pro` files, and publishes them as a new timestamped folder. Both modes share one pipeline and differ only in where the previous deploy lives and where the new one goes.

```text
runner.ts ── Config + env ──┐
                            ▼
localConverterRunner / gDriveConverterRunner
  └─ getDeployableSongs      read every .txt under LOCAL_SOURCE_DIR → songsParser.parseSong
                            │  loaded songs + explicit settings
                            ▼
releaseSongs
  ├─ validation              every song needs a unique `id` and a unique output name
  └─ generateManifest        [{ id, fileName, contentHash }] sorted by file name
                            │
            ┌───────────────┴────────────────┐
            ▼                                ▼
  releaseSongsLocally               releaseSongsToGDrive
  previous = closest folder         previous = closest folder
  in LOCAL_OUT_DIR                  in GDRIVE_ROOT_FOLDER_ID
            │                                │
            └──── getSongDiffFromManifest ───┘
                            │
                            ▼
  compileSong → .pro bytes → <LOCAL_OUT_DIR>/<timestamp>/*.pro
                            │
                            ▼  remote mode only
  gDriveService.uploadAssetsToGDrive → new Drive folder <timestamp>/
```

| Module                                                                                                                                                                                   | Responsibility                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`songsParser.ts`](../src/songsParser.ts)                                                                                                                                                | Splits a `.txt` song into title, metadata, sequence and sections, and rejects sections missing from the sequence. |
| [`proPresenterMatchingGroupDeriver.ts`](../src/proPresenterMatchingGroupDeriver.ts), [`proPresenterMatchingSubGroupLabelDeriver.ts`](../src/proPresenterMatchingSubGroupLabelDeriver.ts) | Map a section code such as `c2` or `v1.2` to its ProPresenter group (`Chorus 2`) and slide label (`2/2`).         |
| [`proPresenter7SongConverter.ts`](../src/proPresenter7SongConverter.ts)                                                                                                                  | Builds the protobuf `Presentation`; see [ProPresenter format](propresenter-format.md).                            |
| [`compileSong.ts`](../src/compileSong.ts)                                                                                                                                                | Compiles one parsed song and its `Config` to `.pro` bytes, without files, network, clock or environment.          |
| [`txtToRtfConverter.ts`](../src/txtToRtfConverter.ts)                                                                                                                                    | Renders section text into the RTF template, escaping Romanian characters.                                         |
| [`converterService.ts`](../src/converterService.ts)                                                                                                                                      | Shared deploy steps: reading songs, name collisions, the diff and writing `.pro` files.                           |
| [`localConverterRunner.ts`](../src/localConverterRunner.ts), [`gDriveConverterRunner.ts`](../src/gDriveConverterRunner.ts)                                                               | The two deploy modes: read the environment and the song files, then call `releaseSongs`.                          |
| [`releaseSongs.ts`](../src/releaseSongs.ts)                                                                                                                                              | Releases loaded songs locally or to Drive; see [Releasing loaded songs](#releasing-loaded-songs).                 |
| [`input/`](../src/input)                                                                                                                                                                 | Validates a JSON song bundle and presentation config and turns them into loaded songs and a `Config`.             |
| [`cli/`](../src/cli)                                                                                                                                                                     | The [deploy command](deploy-command.md): checks its options and files, then calls `releaseSongs`.                 |
| [`gDriveClient.ts`](../src/gDriveClient.ts)                                                                                                                                              | Creates a Google Drive client from explicit credentials.                                                          |
| [`gDriveService.ts`](../src/gDriveService.ts)                                                                                                                                            | Google Drive requests: list deploy folders, read a manifest, upload a deploy.                                     |

## Releasing loaded songs

`releaseSongsLocally` and `releaseSongsToGDrive` take songs that are already parsed, so a caller can load them from anywhere. They never read song files, `.env` or application settings from the environment: the config, output folder, start time, Drive client, root folder and `force` are all arguments. The time zone still comes from the process, because folder names use local time.

- Import them from `src/releaseSongs.ts`. The package entrypoint also exports the two runners, which load `.env`.
- Pass the full library. A song that is missing from `songs` counts as removed.
- `fileName` is a plain name without a path, by the rules of the system that runs the release: a backslash is part of a name on macOS and Linux, but a separator on Windows. It keeps its `.txt` ending, because manifests and `songsToBeDeleted.json` record that name.
- Songs must already be parsed and valid. Only missing or duplicate IDs, names with a path and colliding output names are checked here.
- `log` receives every message and is `console.log` by default. The messages hold song names, IDs and hashes, so the deploy command discards them.
- `getClient` is called once per Drive release, after validation and staging.
- `openFile` opens each staged file for its upload and is a file stream by default. The Drive client does not handle stream errors, so a missing file ends the process; the deploy command passes `openFileInMemory`, which rejects the release instead.
- Drive releases also stage their files in `baseLocalDir`. An upload is not atomic and is not retried, so a failure can leave a partial Drive folder.

## Deploys are folders

Every run creates a folder named after its start time, `YYYY-MM-DD-HH:MM:SS` in the `TZ` time zone. It holds the `manifest.json` of the full library at that moment plus the `.pro` files of the songs that changed. The folders are an append-only history: the next run diffs against the folder whose timestamp is closest to its own, normally the newest one, and the Mac sync replays folders in name order.

```json
{
  "inventory": [
    {
      "id": "8ipLZddXG3Zy7Hbbo93Vm7",
      "fileName": "Aceasta mi-e dorinta sa Te-onorez.txt",
      "contentHash": "418384"
    }
  ],
  "updatedOn": "2024-04-09-17:18:05"
}
```

A run refuses to write into a folder that already exists, so two runs in the same second fail instead of mixing their output.

## What ships

[`getSongDiffFromManifest`](../src/converterService.ts) compares the new manifest with the previous one by song `id`, so a song keeps its identity through renames:

| Change since the previous deploy   | Converted and shipped | Listed in `songsToBeDeleted.json` |
| ---------------------------------- | --------------------- | --------------------------------- |
| New `id`                           | yes                   | no                                |
| Same `id`, different `contentHash` | yes                   | no                                |
| Same `id`, different file name     | yes                   | old file name                     |
| `id` no longer present             | no                    | old file name                     |
| Unchanged                          | no                    | no                                |

The `contentHash` comes from the song file itself, where [`bes-lyrics`](https://github.com/ioanlucut/bes-lyrics) maintains it, so the migrator never hashes lyrics and the upstream repository stays the source of truth.

## Remote deploy, step by step

1. Check that every required environment variable is set.
2. Parse all songs and build the manifest; any invalid song aborts the run before anything is uploaded.
3. List the deploy folders under `GDRIVE_ROOT_FOLDER_ID`. With none, or with `FORCE_RELEASE_OF_ALL_SONGS=true`, convert and upload every song.
4. Otherwise download the `manifest.json` of the folder closest in time and diff against it.
5. With no changes, stop without creating a Drive folder.
6. Convert the changed songs, then create the new Drive folder and upload `manifest.json`, `songsToBeDeleted.json` and the `.pro` files, five uploads at a time.

The local mode follows the same steps against sub-folders of `LOCAL_OUT_DIR` and prints the songs to remove instead of uploading a list.

## After the upload

Google Drive for desktop mirrors the deploy folders onto the presentation Mac, where a cron job stages the newest `.pro` files in a pending folder every minute for a manual ProPresenter import, and clears each song once a read-only check of the ProPresenter workspace database finds the new version; see [Presentation Mac sync](../client-sync-macos/README.md) and [ADR 0001](adr/0001-verify-imports-by-uuid.md). Removed songs are listed but deleted by hand, so an automated mistake can never delete a song from a live library.
