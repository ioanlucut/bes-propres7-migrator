import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { verifyAllBuilds } from '../corpus-oracle/verifyAllBuilds.js';
import {
  getOnlyDeploymentDir,
  type InventoryRow,
  OracleError,
  type PresentationCodec,
  toProFileName,
} from '../corpus-oracle/verifyBuild.js';
import { type BundleSong, createReleaser, readFolder } from './fakeDrive.js';
import { runMacScenario } from './macSync.js';
import {
  addUuidsOfBuild,
  createReleaseVerifier,
  runReleaseControls,
  runReleaseMatrix,
  toInventory,
} from './releaseMatrix.js';

// Runs inside the extracted candidate, on the builds that `run.ts` made. Its
// output may name songs, so `run.ts` only reads the results file.
const SONG_COUNT = 1941;
const RELEASE_CONTROL_COUNT = 16;
const MACRO_UUID = '3ffd01b7-104f-499f-aac9-a13135006d0e';

const workDir = process.argv[2];
const toPath = (...names: string[]) => path.join(workDir, ...names);

const getMeta = (text: string, key: string) => {
  const values = [
    ...text.matchAll(new RegExp(`\\b${key}: *\\{([^{}]+)\\}`, 'g')),
  ];

  if (values.length !== 1) {
    throw new OracleError(`Expected one ${key} per song.`);
  }
  return values[0][1].trim();
};

/** From the raw text, without any code of the exporter or a converter. */
const readInventory = (dir: string): InventoryRow[] => {
  const collator = new Intl.Collator();
  const inventory = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const text = fs.readFileSync(
        path.join(entry.parentPath, entry.name),
        'utf8',
      );
      return {
        id: getMeta(text, 'id'),
        fileName: entry.name,
        contentHash: getMeta(text, 'contentHash'),
      };
    })
    .sort((a, b) => collator.compare(a.fileName, b.fileName));

  [
    inventory.map(({ id }) => id),
    inventory.map(({ fileName }) => toProFileName(fileName)),
  ].forEach((values) => {
    if (values.length !== SONG_COUNT || new Set(values).size !== SONG_COUNT) {
      throw new OracleError(`Expected ${SONG_COUNT} distinct songs.`);
    }
  });
  return inventory;
};

const readBundle = (name: string, inventory: InventoryRow[]) => {
  const { songs } = JSON.parse(
    fs.readFileSync(toPath(`${name}.json`), 'utf8'),
  ) as { songs: BundleSong[] };

  if (JSON.stringify(toInventory(songs)) !== JSON.stringify(inventory)) {
    throw new OracleError('The exported library differs from the song files.');
  }
  return songs;
};

const getEnvironment = () => {
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return {
    node: process.version,
    icu: process.versions.icu,
    unicode: process.versions.unicode,
    platform: process.platform,
    arch: process.arch,
    lang: process.env.LANG,
    lcAll: process.env.LC_ALL,
    locale,
    timeZone,
    year: new Date().getFullYear(),
  };
};

const inventory = readInventory(toPath('exporter', 'verified'));
const editedInventory = readInventory(toPath('exporter-edited', 'verified'));
const songs = readBundle('bundle', inventory);
const editedSongs = readBundle('bundle-edited', editedInventory);

const editedRows = inventory.filter(
  ({ contentHash }, index) =>
    editedInventory[index].contentHash !== contentHash,
);
if (editedRows.length !== 1) {
  throw new OracleError('The edit must change exactly one hash.');
}
const [{ fileName: editedFileName }] = editedRows;

const environment = getEnvironment();
const codec = createRequire(toPath('text', 'compiled-proto', 'index.js'))(
  './presentation.js',
).Presentation as PresentationCodec;
const toBuildDir = (name: string) =>
  getOnlyDeploymentDir(toPath(`out-${name}`));
const dirs = {
  baseline: toBuildDir('text-1'),
  baselineRepeat: toBuildDir('text-2'),
  candidate: toBuildDir('json-1'),
  candidateRepeat: toBuildDir('json-2'),
  baselineEdit: toBuildDir('text-edited'),
  candidateEdit: toBuildDir('json-edited'),
};
const scratchDir = toPath('scratch');
fs.mkdirSync(scratchDir);

const parity = verifyAllBuilds({
  dirs,
  inventory,
  editedInventory,
  editedFileName,
  scratchDir,
  macroUuid: MACRO_UUID,
  // Every build must be from the year in which they are verified.
  year: environment.year,
  codec,
});

// One set for everything from here on, so no release may repeat a UUID of a
// parity build or of another release. Each build is added once.
const verifierOptions = {
  macroUuid: MACRO_UUID,
  codec,
  year: environment.year,
  usedUuids: new Set<string>(),
};
const { usedUuids } = verifierOptions;
Object.values(dirs).forEach((dir) =>
  addUuidsOfBuild(dir, verifierOptions, usedUuids),
);
const parityUuids = usedUuids.size;
if (parityUuids !== parity.distinctUuids) {
  throw new OracleError('The parity builds share generated UUIDs.');
}
const verify = createReleaseVerifier(verifierOptions);

const switches = [
  { name: 'text-to-json', baseDir: dirs.baseline },
  { name: 'json-to-text', baseDir: dirs.candidate },
].flatMap(({ name, baseDir }) => {
  const getStaged = (outName: string) => {
    const names = fs
      .readdirSync(toPath(outName))
      .filter((dir) => dir !== path.basename(baseDir));

    if (names.length !== 1) {
      throw new OracleError('Expected one new deployment folder.');
    }
    return [readFolder(toPath(outName, names[0]))];
  };
  const local = {
    failed: false,
    driveClients: 0,
    duplicateUploads: 0,
    misplacedUploads: 0,
    published: [],
  };
  const noChange = getStaged(`out-${name}`);
  const oneEdit = getStaged(`out-${name}-edited`);
  const reference = path.join(dirs.baselineEdit, toProFileName(editedFileName));

  return [
    {
      name: `${name}, unchanged library`,
      stagedSongs: noChange[0].files.size - 1,
      mismatches: verify(
        { ...local, staged: noChange },
        { inventory, songs: [], driveClients: 0 },
      ),
    },
    {
      name: `${name}, edited song`,
      stagedSongs: oneEdit[0].files.size - 1,
      mismatches: verify(
        { ...local, staged: oneEdit },
        {
          inventory: editedInventory,
          songs: [{ fileName: editedFileName, reference }],
          driveClients: 0,
        },
      ),
    },
  ];
});

const release = createReleaser({
  configPath: toPath('exporter', 'deploy', 'propresenter.json'),
  workDir: scratchDir,
});
const matrix = {
  ...verifierOptions,
  baseDir: dirs.baseline,
  editedDir: dirs.baselineEdit,
  songs,
  editedSongs,
  release,
};
const releases = await runReleaseMatrix(matrix);
const releaseControls = await runReleaseControls(matrix);
const macSync = await runMacScenario({
  ...matrix,
  syncDir: toPath('mac-sync', 'client-sync-macos', 'template'),
  workDir: scratchDir,
  v2Dir: dirs.candidate,
  v2RepeatDir: dirs.candidateRepeat,
});

if (getEnvironment().year !== environment.year) {
  throw new OracleError('The year changed during the checks. Run again.');
}

const hasNoMismatches = (checks: { mismatches: string[] }[]) =>
  checks.length > 0 && checks.every(({ mismatches }) => !mismatches.length);

fs.writeFileSync(
  toPath('results.json'),
  JSON.stringify({
    passed:
      parity.passed &&
      [switches, releases, macSync].every(hasNoMismatches) &&
      releaseControls.length === RELEASE_CONTROL_COUNT &&
      releaseControls.every(({ rejected }) => rejected),
    environment,
    songs: inventory.length,
    parity,
    distinctUuids: { parityBuilds: parityUuids, withReleases: usedUuids.size },
    switches,
    releases,
    releaseControls,
    macSync,
  }),
);
