# Deploy command

`npm run deploy` releases songs from one JSON file with the settings of any church. It is separate from `convert:local` and `convert:remote`, which keep reading `.txt` files and the BES settings in [`runner.ts`](../runner.ts).

Try it with the invented [Harbor Chapel example](examples/harbor-chapel/):

```bash
TZ=Europe/Bucharest npm run deploy -- \
  --input docs/examples/harbor-chapel/bundle.json \
  --config docs/examples/harbor-chapel/presentation.json \
  --out-dir "$(mktemp -d)" \
  --target local
```

## Options

| Option        | Required | Meaning                                                                             |
| ------------- | -------- | ----------------------------------------------------------------------------------- |
| `--input`     | yes      | The [song bundle](#song-bundle)                                                     |
| `--config`    | yes      | The [presentation config](#presentation-config)                                     |
| `--out-dir`   | yes      | Absolute path of the folder that receives one timestamped folder per run            |
| `--target`    | yes      | `local` only writes files; `gdrive` also uploads them                               |
| `--force-all` | no       | Uploads every song instead of the changed ones; only allowed with `--target gdrive` |

`TZ` must name a time zone. It decides the folder names and the current year. The command reads no `.env` file.

The whole bundle and config are checked before anything is written or sent. A problem stops the command with exit code 1 and names its position, such as `songs[3].sections[0].id`, but not the value. A successful run does print song file names.

Pass the full library every time: a song that is missing from the bundle counts as removed. What ships is decided as described in [Architecture](architecture.md#what-ships).

## Google Drive

`--target gdrive` needs these environment variables, and `--target local` ignores them:

| Variable                                                                              | Value                                                              |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `CONNECT_TO_G_DRIVE`                                                                  | Exactly `true`                                                     |
| `GDRIVE_ROOT_FOLDER_ID`                                                               | ID of the folder that receives one sub-folder per run              |
| `GDRIVE_BES_CLIENT_ID`, `GDRIVE_BES_CLIENT_SECRET`, `GDRIVE_BES_CLIENT_REFRESH_TOKEN` | OAuth credentials; see [Google Drive setup](google-drive-setup.md) |

`FORCE_RELEASE_OF_ALL_SONGS` has no effect here. A workflow that calls this command must set `TZ`, the root folder and an absolute `--out-dir` itself, take the credentials from its secrets, and add `--force-all` only when its "deploy all" input is `true`. No workflow uses the command yet.

An upload is not atomic. After a failure, check Drive for a partial folder before running again, because the next run compares with the closest folder.

## Song bundle

See [`bundle.json`](examples/harbor-chapel/bundle.json). Every field is required and unknown fields are rejected.

| Field                     | Rule                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`                 | `1`                                                                                                                                                                                                          |
| `songs`                   | At least one song                                                                                                                                                                                            |
| `songs[].fileName`        | Original `.txt` name without a path, up to 255 bytes, not hidden, without `/`, `\`, `:` or control characters. The `.pro` name is derived from it and must be unique, ignoring case and Unicode composition. |
| `songs[].id`              | Unique short UUID of 22 Base58 characters, not one repeated character                                                                                                                                        |
| `songs[].contentHash`     | 6 lowercase hexadecimal digits, not `000000`; songs may share one. The command cannot tell whether it is up to date, so the exporter must.                                                                   |
| `songs[].title`           | One line of text                                                                                                                                                                                             |
| `songs[].sections`        | At least one section, in the order of the source file                                                                                                                                                        |
| `songs[].sections[].id`   | [Section code](song-format.md#section-codes) without brackets, unique in the song and used in the sequence                                                                                                   |
| `songs[].sections[].text` | Text with `\n` line breaks, without tabs, other control characters, `\`, `{`, `}`, or a `$` before `$`, `&`, `` ` `` or `'`                                                                                  |
| `songs[].sequence`        | Section codes in the order they are sung; repeats are allowed                                                                                                                                                |

Titles and texts have no surrounding whitespace. Codes are lowercase and match completely: `v1`, `v1.2`, `c`, `c2`, `c1.1` and `e` are valid; `v`, `c1`, `v01`, `e2` and `[v1]` are not. Only a section split into parts writes the number `1` for a chorus, pre-chorus, bridge or recital.

## Presentation config

See [`presentation.json`](examples/harbor-chapel/presentation.json). Its version is independent of the bundle's. Every field is required, unknown fields are rejected, and there are no defaults. Texts are one line without surrounding spaces.

| Field                                                     | Rule                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------ |
| `version`                                                 | `1`                                                                      |
| `arrangementName`                                         | Text                                                                     |
| `ccliSettings.publisher`, `ccliSettings.author`           | Text                                                                     |
| `ccliSettings.copyrightYear`                              | A year from 1000 to 9999, or `"current"` for the year of the run in `TZ` |
| `ccliSettings.album`                                      | Text; every `{year}` becomes the copyright year                          |
| `ccliSettings.songNumber`                                 | Integer from 0 to 4294967295                                             |
| `fontConfig.name`, `fontConfig.family`, `fontConfig.face` | Text                                                                     |
| `fontConfig.size`                                         | Above 0, up to 1000                                                      |
| `fontConfig.bold`                                         | `true` or `false`                                                        |
| `graphicSize.width`, `graphicSize.height`                 | Integer from 1 to 16384                                                  |
| `presentationCategory`                                    | Text; every `{year}` becomes the copyright year                          |
| `refMacroId`                                              | UUID of the ProPresenter macro that the first slide runs                 |
| `refMacroName`                                            | Text                                                                     |

The CCLI song title comes from each song. [Configuration](configuration.md#config) explains what the settings do.

`fontConfig` does not change the header of the slide text. That RTF header is [fixed](../src/rtfTemplate.ts) to `CMGSans-BoldCAPS`, 60 pt, bold and white for every church.
