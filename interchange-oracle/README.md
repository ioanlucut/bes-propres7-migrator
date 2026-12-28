# Interchange oracle

Proves that the JSON route (`npm run export:propresenter` in [`bes-lyrics`](https://github.com/ioanlucut/bes-lyrics), then `npm run deploy` here) can replace the text route used in production, and that the text route can take over again. It never contacts Google Drive or a presentation computer, reads no credentials, and only `npm ci` may use the network.

Commit your change, then run it with Node.js 24, `python3` and a clone of `bes-lyrics` that contains the pinned commits:

```bash
npm run test:interchange -- --lyrics "$lyrics_repo" --report "$report"
```

Both are absolute paths, and the report must be a new file outside Git. The [runbook](../docs/json-deploy-runbook.md#rehearse-offline) shows how to set them and read the result.

It takes a few minutes and up to 2 GB of temporary space, and exits with `0` only when every check passes. It is not part of CI, because it needs the song library; [`interchange.spec.ts`](interchange.spec.ts) runs the same checks with four invented songs in `npm test`.

## What it checks

[`run.ts`](run.ts) extracts every pinned commit with `git archive` into a temporary folder, installs each project from its own lockfile, and builds the library with both routes. [`verify.ts`](verify.ts) then runs in the extracted candidate.

- **Parity.** The unchanged [corpus oracle](../corpus-oracle/README.md#what-it-checks) compares two text and two JSON builds, one edited build of each, and runs all of its negative controls. The edit is hashed by the tool of `bes-lyrics`.
- **Switching.** Each route runs over the full release of the other one: the same library ships nothing, and one edited song ships only that song, equal to the verified full build of the edited library.
- **Releases.** The deploy command releases changed libraries to a [fake Drive](fakeDrive.ts) that starts with the text release: unchanged, added, edited, renamed and deleted songs, first and forced releases, duplicates, failed uploads, and the runs after them. Manifests, `.pro` files, removal lists and upload order must match exactly, no file or folder may be created twice, and nothing may be uploaded to an earlier folder. The edit is the one that the exporter wrote.
- **Presentation Mac.** The pinned, unmodified sync script receives the generated files with its own home, folders and a synthetic workspace database. A new version stays pending until the library holds its UUIDs. After each run, the record of every song, the pending files and the reported old titles must match, and the library and the source folder must be unchanged. The two releases that change songs for this check are verified like those above.
- **UUIDs.** Generated UUIDs must be random. None may repeat among the six full parity builds, the switches, the fake Drive releases, the release for the controls and the two changed releases for the Mac. Deliberate copies, such as files delivered to the Mac or replayed by a control, are not counted. Other runs are not compared.
- **Release controls.** Sixteen damaged releases must each be rejected for exactly that damage, among them one changed RTF byte, an unknown field, a repeated or misplaced upload and an invalid folder time.

Git runs without the settings, credentials and hooks of the caller, and never fetches: a commit or file that is missing in the clone stops the check. So does a clone with its own filters, `tar` commands, attributes or line-ending settings, because they can start programs or change the files; use a plain clone.

Use only clones and pinned commits that you trust. The check runs their code, such as npm scripts, and does not protect against a hostile repository. The song library is the one of the pinned commits, from 26 December 2026, and not the latest one.

## The report

The report holds commits, the environment, counts and fixed messages, never song text, names, IDs or paths. The temporary folder is always deleted, also after a failure or an interrupt. The output of a failed step is deleted with it, because it can name songs; the console only shows which step failed.

The builds see the same time zone, locale and year, so a run across New Year fails and must be repeated.

It does not prove that Google Drive or ProPresenter accept the files. See the [runbook](../docs/json-deploy-runbook.md) for what is still open.
