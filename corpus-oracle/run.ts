import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { parseArgs } from 'util';
import { canHostNegativeControls, NEGATIVE_CONTROLS } from './negativeControls';
import {
  getOnlyDeploymentDir,
  InventoryRow,
  OracleError,
  PresentationCodec,
  toProFileName,
  verifyBuild,
} from './verifyBuild';

// The converter of the last verified production deploy.
const BASELINE_COMMIT = 'ebe53cf9df08ae9d1b7fb285724a6becbf456340';
const LYRICS_COMMIT = 'e3f17db738937bc329ae5434e139080de0cc4cf3';
const SONG_COUNT = 1941;
const MACRO_UUID = '3ffd01b7-104f-499f-aac9-a13135006d0e';
const NODE_MAJOR = '24';
const REPO_ROOT = path.join(__dirname, '..');
const RTF_MISMATCH =
  'cues[].actions[].slide.presentation.baseSlide.elements[].element.text.rtfData: bytes differ';

// An allowlist, so no Drive setting or credential of the caller reaches a build.
const BUILD_ENV = {
  PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  TZ: 'Europe/Bucharest',
  CONNECT_TO_G_DRIVE: 'false',
} as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv;

const git = (repo: string, ...args: string[]) => {
  const { status, stdout } = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
  });

  if (status !== 0) {
    throw new OracleError(`"git ${args[0]}" failed. Is the commit available?`);
  }
  return stdout;
};

/** Tool output names songs, so it goes to a file and never to the console. */
const runStep = (
  workDir: string,
  name: string,
  cwd: string,
  command: string[],
  env: Record<string, string> = {},
) => {
  const log = fs.openSync(path.join(workDir, `${name}.log`), 'w');
  const { status } = spawnSync(command[0], command.slice(1), {
    cwd,
    env: { ...BUILD_ENV, ...env },
    stdio: ['ignore', log, log],
  });
  fs.closeSync(log);

  if (status !== 0) {
    throw new OracleError(`Step "${name}" failed with exit ${status}.`);
  }
};

const extractCommit = (
  workDir: string,
  name: string,
  repo: string,
  commit: string,
  ...paths: string[]
) => {
  const target = path.join(workDir, name);
  const archive = `${target}.tar`;
  fs.mkdirSync(target);
  git(repo, 'archive', '-o', archive, commit, ...paths);
  execFileSync('tar', ['-xf', archive, '-C', target]);
  return target;
};

const getBuildEnvironment = () =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-p',
        `JSON.stringify({
          node: process.version, icu: process.versions.icu,
          unicode: process.versions.unicode, platform: process.platform,
          arch: process.arch, year: new Date().getFullYear(),
          ...(({ locale, timeZone }) => ({ locale, timeZone }))(
            Intl.DateTimeFormat().resolvedOptions())
        })`,
      ],
      { env: BUILD_ENV, encoding: 'utf8' },
    ),
  ) as { locale: string; year: number };

const getMeta = (songText: string, key: string) => {
  const values = [
    ...songText.matchAll(new RegExp(`\\b${key}: *\\{([^{}]+)\\}`, 'g')),
  ];

  if (values.length !== 1) {
    throw new OracleError(`Expected one ${key} per song.`);
  }
  return values[0][1].trim();
};

/** Read from Git and the raw text, without any code of the converter. */
const readInventory = (
  lyricsRepo: string,
  corpusDir: string,
  locale: string,
): InventoryRow[] => {
  const files = git(
    lyricsRepo,
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    LYRICS_COMMIT,
    'verified/',
  )
    .split('\0')
    .filter(Boolean);
  const collator = new Intl.Collator(locale);
  const inventory = files
    .map((file) => {
      const text = fs.readFileSync(path.join(corpusDir, file), 'utf8');
      return {
        id: getMeta(text, 'id'),
        fileName: path.basename(file),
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

/** Changes the last line and the hash of one song, but none of its structure. */
const editOneSong = (corpusDir: string, inventory: InventoryRow[]) => {
  const [{ fileName, contentHash }] = inventory;
  const file = fs
    .readdirSync(corpusDir, { recursive: true, encoding: 'utf8' })
    .find((entry) => path.basename(entry) === fileName) as string;
  const filePath = path.join(corpusDir, file);
  const editedHash = `${contentHash}0`;
  const text = fs.readFileSync(filePath, 'utf8');

  fs.writeFileSync(
    filePath,
    `${text.trimEnd()} edited\n`.replace(`{${contentHash}}`, `{${editedHash}}`),
  );

  return inventory.map((row, index) =>
    index === 0 ? { ...row, contentHash: editedHash } : row,
  );
};

/** Compiled by the baseline's own toolchain, whatever the candidate uses. */
const loadBaselineCodec = (workDir: string, baselineRoot: string) => {
  const outDir = path.join(baselineRoot, 'compiled-proto');
  runStep(workDir, 'compile-decoder', baselineRoot, [
    path.join('node_modules', '.bin', 'tsc'),
    ...['--outDir', outDir, '--rootDir', 'proto', '--module', 'commonjs'],
    ...['--target', 'es2022', '--esModuleInterop', '--skipLibCheck'],
    path.join('proto', 'presentation.ts'),
  ]);
  return createRequire(path.join(outDir, 'index.js'))('./presentation.js')
    .Presentation as PresentationCodec;
};

const runOracle = (workDir: string, lyricsRepo: string, candidate: string) => {
  const environment = getBuildEnvironment();
  const corpusDir = extractCommit(
    workDir,
    'corpus',
    lyricsRepo,
    LYRICS_COMMIT,
    'verified',
  );
  const editedCorpusDir = path.join(workDir, 'edited-corpus');
  fs.cpSync(corpusDir, editedCorpusDir, { recursive: true });
  const inventory = readInventory(lyricsRepo, corpusDir, environment.locale);
  const editedInventory = editOneSong(editedCorpusDir, inventory);

  const [baselineRoot, candidateRoot] = [
    { name: 'baseline', commit: BASELINE_COMMIT },
    { name: 'candidate', commit: candidate },
  ].map(({ name, commit }) => {
    const root = extractCommit(workDir, name, REPO_ROOT, commit);
    runStep(workDir, `${name}-install`, root, [
      ...['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    ]);
    return root;
  });
  const codec = loadBaselineCodec(workDir, baselineRoot);

  const build = (name: string, root: string, sourceDir = corpusDir) => {
    const outputRoot = path.join(workDir, `${name}-output`);
    fs.mkdirSync(outputRoot);
    runStep(workDir, name, root, ['npm', 'run', 'convert:local'], {
      LOCAL_SOURCE_DIR: path.join(sourceDir, 'verified'),
      LOCAL_OUT_DIR: outputRoot,
    });
    return getOnlyDeploymentDir(outputRoot);
  };

  const referenceDir = build('baseline-1', baselineRoot);
  const baselineRepeatDir = build('baseline-2', baselineRoot);
  const candidateDir = build('candidate-1', candidateRoot);
  const candidateRepeatDir = build('candidate-2', candidateRoot);
  const candidateEditDir = build(
    'candidate-edit',
    candidateRoot,
    editedCorpusDir,
  );

  if (getBuildEnvironment().year !== environment.year) {
    throw new OracleError('The year changed between the builds. Run again.');
  }

  const usedUuids = new Set<string>();
  const verify = (
    deploymentDir: string,
    options: Partial<Parameters<typeof verifyBuild>[0]> = {},
  ) =>
    verifyBuild({
      deploymentDir,
      referenceDir,
      inventory,
      macroUuid: MACRO_UUID,
      codec,
      usedUuids,
      ...options,
    });

  const reference = verify(referenceDir, { referenceDir: undefined });
  const referenceUuids = new Set(usedUuids);
  const builds = {
    reference,
    'baseline vs baseline': verify(baselineRepeatDir),
    'baseline vs candidate': verify(candidateDir),
    'baseline vs repeated candidate': verify(candidateRepeatDir),
  };
  const edit = verify(candidateEditDir, { inventory: editedInventory });

  const hostFileName = inventory
    .map(({ fileName }) => toProFileName(fileName))
    .find((fileName) =>
      canHostNegativeControls(
        codec.decode(fs.readFileSync(path.join(referenceDir, fileName))),
      ),
    );

  if (!hostFileName) {
    throw new OracleError('No song can host the negative controls.');
  }

  const controls = NEGATIVE_CONTROLS.map(({ name, expected, tamper }) => {
    const parentDir = fs.mkdtempSync(path.join(workDir, 'control-'));
    const deploymentDir = path.join(parentDir, path.basename(candidateDir));
    fs.cpSync(candidateDir, deploymentDir, { recursive: true });
    tamper(
      {
        deploymentDir,
        songFilePath: path.join(deploymentDir, hostFileName),
        otherBuildSongFilePath: path.join(referenceDir, hostFileName),
      },
      codec,
    );
    const { mismatches } = verify(deploymentDir, {
      usedUuids: new Set(referenceUuids),
    });
    fs.rmSync(parentDir, { recursive: true });

    return {
      name,
      rejectedAsExpected:
        Object.keys(mismatches).join('\n') === expected.join('\n'),
      mismatches,
    };
  });

  const passed =
    Object.values(builds).every(
      ({ songs, mismatches }) =>
        songs === SONG_COUNT && Object.keys(mismatches).length === 0,
    ) &&
    edit.songs === SONG_COUNT &&
    JSON.stringify(edit.mismatches) === JSON.stringify({ [RTF_MISMATCH]: 1 }) &&
    controls.every(({ rejectedAsExpected }) => rejectedAsExpected);

  return {
    passed,
    commits: {
      baseline: BASELINE_COMMIT,
      candidate,
      lyrics: LYRICS_COMMIT,
    },
    environment,
    songs: inventory.length,
    builds,
    'candidate after editing one song': edit,
    distinctUuids: usedUuids.size,
    controls,
  };
};

const main = () => {
  const { values } = parseArgs({
    options: {
      lyrics: { type: 'string' },
      candidate: { type: 'string' },
      report: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });

  if (!values.lyrics) {
    throw new OracleError('Pass --lyrics <path of a bes-lyrics clone>.');
  }
  if (process.versions.node.split('.')[0] !== NODE_MAJOR) {
    throw new OracleError(`Use Node.js ${NODE_MAJOR}, like the deploy.`);
  }
  if (!values.candidate && git(REPO_ROOT, 'status', '--porcelain')) {
    throw new OracleError('Commit first: the candidate is the HEAD commit.');
  }

  const candidate = git(
    REPO_ROOT,
    'rev-parse',
    '--verify',
    `${values.candidate ?? 'HEAD'}^{commit}`,
  ).trim();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-oracle-'));

  try {
    const report = runOracle(workDir, path.resolve(values.lyrics), candidate);
    const json = JSON.stringify(report, null, 2);
    console.log(json);
    if (values.report) {
      fs.writeFileSync(values.report, `${json}\n`);
    }
    process.exitCode = report.passed ? 0 : 1;
  } finally {
    if (values.keep) {
      console.error(`Kept private build files in ${workDir}`);
    } else {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
};

try {
  main();
} catch (error) {
  // Other errors may quote file names or song text.
  console.error(
    error instanceof OracleError
      ? error.message
      : `Unexpected ${(error as Error).name}; details withheld.`,
  );
  process.exitCode = 1;
}
