# Corpus oracle

Proves that a commit still converts the whole song library exactly like the last converter verified in production. It runs offline and never touches Google Drive or a presentation computer; only `npm ci` may use the network.

Commit your change, then run it with Node.js 24 and a clone of [`bes-lyrics`](https://github.com/ioanlucut/bes-lyrics) that contains the pinned commit:

```bash
npm run test:corpus -- --lyrics <path-to-bes-lyrics> --report <file-outside-the-repository>
```

It exits with `0` only when every check passes. `--candidate <commit>` checks another commit than `HEAD`.

## What it checks

[`run.ts`](run.ts) extracts the pinned converter, the candidate and the pinned songs with `git archive`, installs each converter from its own lockfile, and runs `npm run convert:local` into fresh folders: twice with the pinned converter, twice with the candidate, and once more with each after editing one song.

- **Inventory.** The IDs, file names and hashes are read from Git and the raw text, without converter code. The manifest must match them exactly, order included, its folder must be named after a valid time in the build year, and there must be one `.pro` file for each song and nothing else.
- **Content.** Every field decoded with the pinned decoder must be equal, RTF bytes included. Encoding the decoded song again must give the same bytes, because the decoder drops unknown fields silently.
- **Edit.** With the pinned converter, the edit must change the text of that one song and nothing else. The candidate's edited build must then equal the pinned converter's.
- **UUIDs.** Generated UUIDs may differ, but only one-to-one, and every reference must follow. They must be random and never repeat across songs or builds. The macro UUID must be the configured one, and no generated UUID may equal it.
- **Negative controls.** Each entry of [`negativeControls.ts`](negativeControls.ts) damages a copy of the pinned converter's second build. The run fails unless that damage is reported, and nothing else is. The controls are skipped, and the run fails, when the pinned converter's own builds do not verify.

The builds see the same time zone, locale and year; the year is part of the output, so a run across New Year stops and asks to be repeated.

## Reading a failure

The report holds field paths and counts, never song text, names or IDs; `<unknown>` stands for a property that should not exist. A missing or damaged file is counted, and the rest is still compared. Add `--keep` to keep the builds and logs in a temporary folder. They contain the songs, so delete the folder afterwards and never commit or upload it.

When an output change is intended, verify it in production first, then move `BASELINE_COMMIT` to that converter. Updating `LYRICS_COMMIT` also needs the new `SONG_COUNT`.
