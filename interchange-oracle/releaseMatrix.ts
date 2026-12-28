import fs from 'fs';
import path from 'path';
import {
  checkPresentationUuids,
  comparePresentations,
  Mismatches,
} from '../corpus-oracle/comparePresentations.js';
import {
  type InventoryRow,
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
const RTF_MISMATCH =
  'cues[].actions[].slide.presentation.baseSlide.elements[].element.text.rtfData: bytes differ';

const ADDED_ID = 'ExampLeSongAdded111111';
const ADDED_FILE_NAME = 'Interchange added song.txt';
const RENAMED_FILE_NAME = 'Interchange renamed song.txt';

export type ExpectedSong = {
  fileName: string;
  /** A `.pro` file with the same content, or before its edit if `isEdited`. */
  reference?: string;
  isEdited?: boolean;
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
  baseDir: string;
  macroUuid: string;
  codec: PresentationCodec;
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

/**
 * Compares releases with what they should contain. No generated UUID may occur
 * twice, neither in `baseDir` nor in any release that was verified before.
 */
export const createReleaseVerifier = ({
  baseDir,
  macroUuid,
  codec,
}: VerifierOptions) => {
  const usedUuids = new Set<string>();

  const getSongMismatches = (
    content: Buffer | undefined,
    { reference, isEdited }: ExpectedSong,
  ) => {
    try {
      const presentation = codec.decode(content as Buffer);
      const mismatches: Mismatches = new Map();
      const differences: Mismatches = new Map();

      checkPresentationUuids(presentation, macroUuid, usedUuids, mismatches);
      if (reference) {
        comparePresentations(
          codec.decode(fs.readFileSync(reference)),
          presentation,
          differences,
        );
      }
      if (!isSame([...differences], isEdited ? [[RTF_MISMATCH, 1]] : [])) {
        mismatches.set('content differs', 1);
      }
      return [...mismatches.keys()];
    } catch {
      return ['cannot be decoded'];
    }
  };

  [...readFolder(baseDir).files]
    .filter(([name]) => name !== MANIFEST)
    .forEach(([, content]) =>
      checkPresentationUuids(
        codec.decode(content),
        macroUuid,
        usedUuids,
        new Map(),
      ),
    );

  return (
    { failed, driveClients, staged, published }: Release,
    expected: ExpectedRelease,
  ) => {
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
    };

    if (published && expected.published) {
      checkPublished(published, expected.published);
    } else {
      check(!published, 'drive: published a folder');
      check(!expected.published, 'drive: published no folder');
    }

    if (staged && expected.songs) {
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
      check(!expected.songs, 'staging: wrote nothing');
    }

    return [...mismatches];
  };
};

const toEditedSong = (song: BundleSong): BundleSong => ({
  ...song,
  contentHash: song.contentHash === 'abcdef' ? 'abcdee' : 'abcdef',
  sections: song.sections.map((section, index) =>
    index === song.sections.length - 1
      ? { ...section, text: `${section.text} edited` }
      : section,
  ),
});

type MatrixOptions = VerifierOptions & {
  songs: BundleSong[];
  release: Releaser;
};

/** The songs are taken by the order of the inventory, like the removal list. */
const createFixture = ({ baseDir, songs }: MatrixOptions) => {
  const byId = new Map(songs.map((song) => [song.id, song]));
  const ordered = toInventory(songs).map(
    ({ id }) => byId.get(id) as BundleSong,
  );
  const [first, second, third, ...others] = ordered;
  const toReference = ({ fileName }: BundleSong) =>
    path.join(baseDir, toProFileName(fileName));
  const toExpected = (song: BundleSong): ExpectedSong => ({
    fileName: song.fileName,
    reference: toReference(song),
  });

  return {
    songs: ordered,
    first,
    second,
    third,
    others,
    toExpected,
    editedFirst: toEditedSong(first),
    expectedEdit: { ...toExpected(first), isEdited: true },
    base: readFolder(baseDir),
  };
};

const toFiles = (songs: ExpectedSong[], ...lists: string[]) => [
  ...lists,
  ...songs.map(({ fileName }) => toProFileName(fileName)),
];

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
      songs: [...(result.published?.files.keys() ?? [])].filter((file) =>
        file.endsWith('.pro'),
      ).length,
      removals: result.published?.files.has(REMOVALS)
        ? (parseJson(result.published.files.get(REMOVALS)) as string[]).length
        : null,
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
  ) =>
    run(
      name,
      library,
      {
        songs: changed,
        removals,
        published: toFiles(changed, MANIFEST, REMOVALS),
      },
      { drive },
    );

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
  await runIncremental(
    'run after deleting the partial folder',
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

/** Damages a correct release in memory. Each damage must be reported. */
export const runReleaseControls = async (options: MatrixOptions) => {
  const { baseDir, release } = options;
  const { editedFirst, second, third, others, base, expectedEdit } =
    createFixture(options);
  const library = [editedFirst, second, ...others];
  const songFile = toProFileName(editedFirst.fileName);
  const good = await release({ songs: library, drive: [base] });
  const expected: ExpectedRelease = {
    inventory: toInventory(library),
    songs: [expectedEdit],
    removals: [third.fileName],
    published: [MANIFEST, REMOVALS, songFile],
  };
  const isRejected = (
    tamper: (
      staged: Map<string, Buffer>,
      published: Map<string, Buffer>,
    ) => void,
    tamperedExpectation = expected,
  ) => {
    const copy = (folder?: Folder): Folder => ({
      name: String(folder?.name),
      files: new Map(folder?.files),
    });
    const [staged, published] = [copy(good.staged), copy(good.published)];
    tamper(staged.files, published.files);
    return createReleaseVerifier(options)(
      { ...good, staged, published },
      tamperedExpectation,
    );
  };
  const replaceBoth =
    (name: string, content: Buffer) =>
    (...folders: Map<string, Buffer>[]) =>
      folders.forEach((files) => files.set(name, content));
  const manifest = parseJson(good.staged?.files.get(MANIFEST)) as {
    inventory: InventoryRow[];
  };

  if (isRejected(() => undefined).length) {
    return [];
  }

  return [
    {
      name: 'song is not uploaded',
      expected: 'drive: files differ',
      mismatches: isRejected((_staged, published) =>
        published.delete(songFile),
      ),
    },
    {
      name: 'unchanged song is uploaded',
      expected: 'drive: files differ',
      mismatches: isRejected((_staged, published) =>
        published.set(
          toProFileName(second.fileName),
          base.files.get(toProFileName(second.fileName)) as Buffer,
        ),
      ),
    },
    {
      name: 'removal list is empty',
      expected: 'staging: removal list differs',
      mismatches: isRejected(replaceBoth(REMOVALS, Buffer.from('[]'))),
    },
    {
      name: 'manifest row is missing',
      expected: 'staging: manifest differs',
      mismatches: isRejected(
        replaceBoth(
          MANIFEST,
          Buffer.from(
            JSON.stringify({
              ...manifest,
              inventory: manifest.inventory.slice(1),
            }),
          ),
        ),
      ),
    },
    {
      name: 'uploaded bytes differ',
      expected: 'drive: bytes differ from staging',
      mismatches: isRejected((_staged, published) =>
        published.set(songFile, Buffer.alloc(1)),
      ),
    },
    {
      name: 'song repeats an earlier conversion',
      expected: 'song: uuid: UUID is not fresh',
      mismatches: isRejected(
        replaceBoth(songFile, fs.readFileSync(path.join(baseDir, songFile))),
      ),
    },
    {
      name: 'folder is published without a change',
      expected: 'drive: published a folder',
      mismatches: isRejected(() => undefined, {
        ...expected,
        published: undefined,
      }),
    },
  ].map(({ name, expected: expectedMismatch, mismatches }) => ({
    name,
    rejected: mismatches.includes(expectedMismatch),
  }));
};
