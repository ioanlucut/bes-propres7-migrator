import fs from 'fs';
import path from 'path';
import {
  checkPresentationUuids,
  comparePresentations,
  Mismatches,
} from '../corpus-oracle/comparePresentations.js';
import {
  type InventoryRow,
  OracleError,
  type PresentationCodec,
  toProFileName,
} from '../corpus-oracle/verifyBuild.js';
import {
  type BundleSong,
  type Folder,
  readFolder,
  type Release,
  type Releaser,
} from './fakeDrive.js';

// Literal on purpose: the presentation computers rely on these names.
const MANIFEST = 'manifest.json';
const REMOVALS = 'songsToBeDeleted.json';

const ADDED_ID = 'ExampLeSongAdded111111';
const ADDED_FILE_NAME = 'Interchange added song.txt';
export const RENAMED_FILE_NAME = 'Interchange renamed song.txt';

export type ExpectedSong = {
  fileName: string;
  /** A verified `.pro` file that is equal except for its generated UUIDs. */
  reference: string;
};

export type ExpectedRelease = {
  inventory: InventoryRow[];
  /** Converted songs. Without it, nothing may be staged. */
  songs?: ExpectedSong[];
  /** File names in the Drive folder. Without it, there must be no folder. */
  published?: string[];
  removals?: string[];
  failed?: boolean;
  driveClients?: number;
};

type VerifierOptions = {
  macroUuid: string;
  codec: PresentationCodec;
  year: number;
  /** Every generated UUID so far. Verified releases must not repeat one. */
  usedUuids: Set<string>;
};

const toSortedJson = (values: Iterable<string>) =>
  JSON.stringify([...values].sort());

const isSame = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

const parseJson = (content?: Buffer): unknown => {
  try {
    return JSON.parse(String(content));
  } catch {
    return undefined;
  }
};

const toRow = ({ id, fileName, contentHash }: BundleSong) => ({
  id,
  fileName,
  contentHash,
});

export const toInventory = (songs: BundleSong[]): InventoryRow[] => {
  const collator = new Intl.Collator();
  return songs
    .map(toRow)
    .sort((a, b) => collator.compare(a.fileName, b.fileName));
};

/** The number of removed songs, or `null` unless the file lists only texts. */
const countRemovals = (content?: Buffer) => {
  const removals = parseJson(content);
  return Array.isArray(removals) &&
    removals.every((name) => typeof name === 'string')
    ? removals.length
    : null;
};

const isTimeOfYear = (name: string, year: number) => {
  const [, date, time] =
    /^(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}:\d{2})$/.exec(name) ?? [];
  const isoDate = `${date}T${time}.000Z`;
  const parsedDate = new Date(isoDate);
  return (
    !Number.isNaN(parsedDate.getTime()) &&
    // Rejects days such as February 30.
    parsedDate.toISOString() === isoDate &&
    parsedDate.getUTCFullYear() === year
  );
};

/** For a build that was already verified, so its findings are dropped. */
export const addUuidsOfBuild = (
  dir: string,
  { codec, macroUuid }: Pick<VerifierOptions, 'codec' | 'macroUuid'>,
  usedUuids: Set<string>,
) =>
  readFolder(dir).files.forEach((content, name) => {
    if (name.endsWith('.pro')) {
      checkPresentationUuids(
        codec.decode(content),
        macroUuid,
        usedUuids,
        new Map(),
      );
    }
  });

/** Compares releases with what they should contain. */
export const createReleaseVerifier = ({
  macroUuid,
  codec,
  year,
  usedUuids,
}: VerifierOptions) => {
  const getSongMismatches = (
    content: Buffer | undefined,
    { reference }: ExpectedSong,
  ) => {
    try {
      const presentation = codec.decode(content as Buffer);
      const mismatches: Mismatches = new Map();
      const differences: Mismatches = new Map();

      checkPresentationUuids(presentation, macroUuid, usedUuids, mismatches);
      comparePresentations(
        codec.decode(fs.readFileSync(reference)),
        presentation,
        differences,
      );
      return [
        ...mismatches.keys(),
        ...(differences.size ? ['content differs'] : []),
        // The decoder skips unknown fields silently.
        ...(content?.equals(codec.encode(presentation).finish())
          ? []
          : ['re-encoding changes the bytes']),
      ];
    } catch {
      return ['cannot be decoded'];
    }
  };

  return (release: Release, expected: ExpectedRelease) => {
    const { failed, driveClients, duplicateUploads, misplacedUploads } =
      release;
    const [staged] = release.staged ?? [];
    const [published] = release.published;
    const mismatches = new Set<string>();
    const check = (isCorrect: boolean, message: string) => {
      if (!isCorrect) {
        mismatches.add(message);
      }
    };

    check(failed === (expected.failed ?? false), 'command: result differs');
    check(
      driveClients === (expected.driveClients ?? 1),
      'drive: client count differs',
    );
    check(duplicateUploads === 0, 'drive: uploaded a file twice');
    check(
      misplacedUploads === 0,
      'drive: uploaded a file outside the new folder',
    );
    check(release.published.length <= 1, 'drive: published several folders');
    check((release.staged ?? []).length <= 1, 'staging: wrote several folders');

    const checkPublished = (folder: Folder, names: string[]) => {
      const uploaded = [...folder.files.keys()];
      const lists = uploaded.filter((name) => !name.endsWith('.pro'));

      check(
        toSortedJson(uploaded) === toSortedJson(names),
        'drive: files differ',
      );
      check(
        isSame(
          uploaded.slice(0, lists.length),
          [MANIFEST, REMOVALS].filter((name) => lists.includes(name)),
        ),
        'drive: a song was uploaded before the lists',
      );
      check(folder.name === staged?.name, 'drive: folder name differs');
      check(
        [...folder.files].every(([name, content]) =>
          staged?.files.get(name)?.equals(content),
        ),
        'drive: bytes differ from staging',
      );
      check(
        !names.includes(REMOVALS) ||
          countRemovals(folder.files.get(REMOVALS)) !== null,
        'drive: removal list is malformed',
      );
    };

    if (published && expected.published) {
      checkPublished(published, expected.published);
    } else {
      check(!published, 'drive: published a folder');
      check(!expected.published, 'drive: published no folder');
    }

    if (staged && expected.songs) {
      check(
        isTimeOfYear(staged.name, year),
        'staging: folder is not a time of this year',
      );
      check(
        toSortedJson(staged.files.keys()) ===
          toSortedJson([
            MANIFEST,
            ...(expected.removals ? [REMOVALS] : []),
            ...expected.songs.map(({ fileName }) => toProFileName(fileName)),
          ]),
        'staging: files differ',
      );
      check(
        isSame(parseJson(staged.files.get(MANIFEST)), {
          inventory: expected.inventory,
          updatedOn: staged.name,
        }),
        'staging: manifest differs',
      );
      check(
        isSame(parseJson(staged.files.get(REMOVALS)), expected.removals),
        'staging: removal list differs',
      );
      expected.songs.forEach((song) =>
        getSongMismatches(
          staged.files.get(toProFileName(song.fileName)),
          song,
        ).forEach((mismatch) => mismatches.add(`song: ${mismatch}`)),
      );
    } else {
      check(!staged, 'staging: wrote files');
      check(
        Boolean(expected.songs) || !release.staged,
        'staging: created the output folder',
      );
      check(!expected.songs, 'staging: wrote nothing');
    }

    return [...mismatches];
  };
};

export type MatrixOptions = VerifierOptions & {
  /** A verified full release of `songs`, on which the releases build. */
  baseDir: string;
  /** A verified full release of `editedSongs`. */
  editedDir: string;
  songs: BundleSong[];
  /** The same songs in the same order, one of them with another text. */
  editedSongs: BundleSong[];
  release: Releaser;
};

/** The other songs keep the order of the inventory, like the removal list. */
export const createFixture = ({
  baseDir,
  editedDir,
  songs,
  editedSongs,
}: MatrixOptions) => {
  const edits = editedSongs.filter(
    ({ contentHash }, index) => contentHash !== songs[index].contentHash,
  );

  if (edits.length !== 1) {
    throw new OracleError('Expected one edited song.');
  }

  const [editedFirst] = edits;
  const byId = new Map(songs.map((song) => [song.id, song]));
  const first = byId.get(editedFirst.id) as BundleSong;
  const [second, third, ...others] = toInventory(songs)
    .filter(({ id }) => id !== first.id)
    .map(({ id }) => byId.get(id) as BundleSong);
  const toExpected = ({ fileName }: BundleSong): ExpectedSong => ({
    fileName,
    reference: path.join(baseDir, toProFileName(fileName)),
  });

  return {
    songs: [first, second, third, ...others],
    first,
    second,
    third,
    others,
    toExpected,
    editedFirst,
    expectedEdit: {
      fileName: first.fileName,
      reference: path.join(editedDir, toProFileName(first.fileName)),
    },
    base: readFolder(baseDir),
  };
};

const toFiles = (songs: ExpectedSong[], ...lists: string[]) => [
  ...lists,
  ...songs.map(({ fileName }) => toProFileName(fileName)),
];

export const toIncrementalRelease = (
  songs: ExpectedSong[],
  removals: string[],
) => ({
  songs,
  removals,
  published: toFiles(songs, MANIFEST, REMOVALS),
});

/** Releases changed libraries over the full release in `baseDir`. */
export const runReleaseMatrix = async (options: MatrixOptions) => {
  const { release } = options;
  const verify = createReleaseVerifier(options);
  const { songs, first, second, third, others, base, ...fixture } =
    createFixture(options);
  const { toExpected, editedFirst, expectedEdit } = fixture;
  const all = songs.map(toExpected);
  const edited = [editedFirst, second, third, ...others];
  const allWithEdit = [expectedEdit, ...all.slice(1)];
  const cases: {
    name: string;
    songs: number;
    removals: number | null;
    mismatches: string[];
  }[] = [];

  const run = async (
    name: string,
    library: BundleSong[],
    expected: Omit<ExpectedRelease, 'inventory'>,
    {
      drive = [base],
      ...rest
    }: { drive?: Folder[]; force?: boolean; failUploadOf?: string } = {},
  ) => {
    // A copy, so every case can start from the same Drive.
    const nextDrive = [...drive];
    const result = await release({ songs: library, drive: nextDrive, ...rest });
    const mismatches = verify(result, {
      ...expected,
      inventory: toInventory(library),
    });

    cases.push({
      name,
      songs: [...(result.published[0]?.files.keys() ?? [])].filter((file) =>
        file.endsWith('.pro'),
      ).length,
      removals: countRemovals(result.published[0]?.files.get(REMOVALS)),
      mismatches,
    });
    return nextDrive;
  };

  const runIncremental = (
    name: string,
    library: BundleSong[],
    changed: ExpectedSong[],
    removals: string[],
    drive?: Folder[],
  ) => run(name, library, toIncrementalRelease(changed, removals), { drive });

  const fullRelease = (released: ExpectedSong[]) => ({
    songs: released,
    published: toFiles(released, MANIFEST),
  });

  await run('unchanged library', songs, { songs: [] });
  await runIncremental(
    'added song',
    [...songs, { ...first, id: ADDED_ID, fileName: ADDED_FILE_NAME }],
    [{ ...toExpected(first), fileName: ADDED_FILE_NAME }],
    [],
  );
  await runIncremental('edited song', edited, [expectedEdit], []);
  await runIncremental(
    'renamed song',
    [first, { ...second, fileName: RENAMED_FILE_NAME }, third, ...others],
    [{ ...toExpected(second), fileName: RENAMED_FILE_NAME }],
    [second.fileName],
  );
  await runIncremental(
    'deleted and edited song',
    [editedFirst, second, ...others],
    [expectedEdit],
    [third.fileName],
  );
  await runIncremental(
    'only a deleted song',
    [first, second, ...others],
    [],
    [third.fileName],
  );
  // The list then names a file that the same release ships.
  await runIncremental(
    'renamed to the name of a deleted song',
    [first, { ...second, fileName: third.fileName }, ...others],
    [{ ...toExpected(second), fileName: third.fileName }],
    [second.fileName, third.fileName],
  );
  await run('first release', songs, fullRelease(all), { drive: [] });
  await run('forced release', songs, fullRelease(all), { force: true });

  const rejected = { failed: true, driveClients: 0 };
  await run(
    'duplicate ID',
    [...songs, { ...first, fileName: ADDED_FILE_NAME }],
    {
      ...rejected,
    },
  );
  await run(
    'duplicate output name',
    [
      ...songs,
      {
        ...first,
        id: ADDED_ID,
        fileName: first.fileName.replace(/^.*(?=\.txt$)/, (stem) =>
          stem.toUpperCase(),
        ),
      },
    ],
    rejected,
  );

  // Current behavior and not a guarantee: a partial folder counts as released.
  const withoutSong = await run(
    'failed song upload',
    edited,
    {
      failed: true,
      songs: [expectedEdit],
      removals: [],
      published: [MANIFEST, REMOVALS],
    },
    { failUploadOf: toProFileName(first.fileName) },
  );
  await run(
    'plain run after a failed song upload',
    edited,
    { songs: [] },
    { drive: withoutSong },
  );
  await run(
    'forced run after a failed song upload',
    edited,
    fullRelease(allWithEdit),
    { drive: withoutSong, force: true },
  );
  // Outside the root, no query of a release finds the folder.
  await runIncremental(
    'run with the partial folder outside the root',
    edited,
    [expectedEdit],
    [],
    withoutSong.slice(0, -1),
  );
  const withoutManifest = await run(
    'failed manifest upload',
    edited,
    { failed: true, songs: [expectedEdit], removals: [], published: [] },
    { failUploadOf: MANIFEST },
  );
  await run(
    'plain run after a failed manifest upload',
    edited,
    { failed: true, songs: [] },
    { drive: withoutManifest },
  );
  await run(
    'forced run after a failed manifest upload',
    edited,
    fullRelease(allWithEdit),
    { drive: withoutManifest, force: true },
  );

  return cases;
};

/** Damages a correct release in memory, and expects exactly these findings. */
export const runReleaseControls = async (options: MatrixOptions) => {
  const { codec, editedDir, release, usedUuids, year } = options;
  const { editedFirst, second, third, others, base, expectedEdit } =
    createFixture(options);
  const library = [editedFirst, second, ...others];
  const songFile = toProFileName(editedFirst.fileName);
  const secondFile = toProFileName(second.fileName);
  const good = await release({ songs: library, drive: [base] });
  const expected: ExpectedRelease = {
    inventory: toInventory(library),
    ...toIncrementalRelease([expectedEdit], [third.fileName]),
  };
  const uuidsBefore = new Set(usedUuids);

  if (createReleaseVerifier(options)(good, expected).length) {
    return [];
  }

  const [stagedFolder] = good.staged as Folder[];
  const [publishedFolder] = good.published;
  const song = stagedFolder.files.get(songFile) as Buffer;
  const manifest = parseJson(stagedFolder.files.get(MANIFEST)) as {
    inventory: InventoryRow[];
    updatedOn: string;
  };
  const withFile = (
    { name, files }: Folder,
    file: string,
    content: Buffer,
  ): Folder => ({ name, files: new Map(files).set(file, content) });
  const published = (file: string, content: Buffer) => ({
    published: [withFile(publishedFolder, file, content)],
  });
  const both = (file: string, content: Buffer) => ({
    ...published(file, content),
    staged: [withFile(stagedFolder, file, content)],
  });
  const bothManifests = (change: object) =>
    both(MANIFEST, Buffer.from(JSON.stringify({ ...manifest, ...change })));
  const renamedFolders = (name: string) => {
    const changed = bothManifests({ updatedOn: name });
    return {
      staged: changed.staged.map((folder) => ({ ...folder, name })),
      published: changed.published.map((folder) => ({ ...folder, name })),
    };
  };
  const otherTime = [1, 2]
    .map((day) => `${year}-01-0${day}-00:00:00`)
    .find((time) => time !== manifest.updatedOn);
  const withoutSong = (() => {
    const files = new Map(publishedFolder.files);
    files.delete(songFile);
    return { published: [{ ...publishedFolder, files }] };
  })();
  const damagedRtf = (() => {
    // A copy, because the decoded bytes share the memory of their input.
    const presentation = codec.decode(Buffer.from(song));
    const rtf = presentation.cues
      .flatMap(({ actions }) => actions)
      .flatMap(({ slide }) => slide?.presentation?.baseSlide?.elements ?? [])
      .map(({ element }) => element?.text?.rtfData)
      .filter((data) => data?.length)
      .at(-1) as Uint8Array;
    rtf[rtf.length - 1] ^= 1;
    return Buffer.from(codec.encode(presentation).finish());
  })();
  const controls: {
    name: string;
    expected: string[];
    change?: Partial<Release>;
    expectation?: Partial<ExpectedRelease>;
  }[] = [
    {
      name: 'song is not uploaded',
      expected: ['drive: files differ'],
      change: withoutSong,
    },
    {
      name: 'unchanged song is uploaded',
      expected: ['drive: files differ', 'drive: bytes differ from staging'],
      change: published(secondFile, base.files.get(secondFile) as Buffer),
    },
    {
      name: 'uploaded bytes differ',
      expected: ['drive: bytes differ from staging'],
      change: published(songFile, Buffer.alloc(1)),
    },
    {
      name: 'removal list is empty',
      expected: ['staging: removal list differs'],
      change: both(REMOVALS, Buffer.from('[]')),
    },
    {
      name: 'manifest row is missing',
      expected: ['staging: manifest differs'],
      change: bothManifests({ inventory: manifest.inventory.slice(1) }),
    },
    {
      name: 'manifest timestamp differs from its folder',
      expected: ['staging: manifest differs'],
      change: bothManifests({ updatedOn: otherTime }),
    },
    {
      name: 'folder is named after a day that does not exist',
      expected: ['staging: folder is not a time of this year'],
      change: renamedFolders(`${year}-02-30-00:00:00`),
    },
    {
      name: 'folder is from another year',
      expected: ['staging: folder is not a time of this year'],
      change: renamedFolders(`${year - 1}-01-01-00:00:00`),
    },
    {
      name: 'one RTF byte differs',
      expected: ['song: content differs'],
      change: both(songFile, damagedRtf),
    },
    {
      name: 'song holds a field the decoder does not know',
      expected: ['song: re-encoding changes the bytes'],
      // Field 15000 with the value 1.
      change: both(
        songFile,
        Buffer.concat([song, Buffer.from([0xc0, 0xa9, 0x07, 0x01])]),
      ),
    },
    {
      name: 'song repeats an earlier conversion',
      expected: ['song: UUID is not fresh'],
      change: both(songFile, fs.readFileSync(path.join(editedDir, songFile))),
    },
    {
      name: 'file is uploaded twice',
      expected: ['drive: uploaded a file twice'],
      change: { duplicateUploads: 1 },
    },
    {
      name: 'file is uploaded to an earlier folder',
      expected: ['drive: uploaded a file outside the new folder'],
      change: { misplacedUploads: 1 },
    },
    {
      name: 'second Drive folder is created',
      expected: ['drive: published several folders'],
      change: { published: [publishedFolder, publishedFolder] },
    },
    {
      name: 'second staging folder is created',
      expected: ['staging: wrote several folders'],
      change: { staged: [stagedFolder, stagedFolder] },
    },
    {
      name: 'folder is published without a change',
      expected: ['drive: published a folder'],
      expectation: { published: undefined },
    },
  ];

  return controls.map(({ name, expected: findings, change, expectation }) => {
    const mismatches = createReleaseVerifier({
      ...options,
      usedUuids: new Set(uuidsBefore),
    })({ ...good, ...change }, { ...expected, ...expectation });
    // A repeated song reports each kind of UUID on its own.
    const kinds = mismatches.map((mismatch) =>
      mismatch.replace(/^song: .*: (?=UUID is not fresh$)/, 'song: '),
    );

    return {
      name,
      rejected: toSortedJson(new Set(kinds)) === toSortedJson(findings),
    };
  });
};
