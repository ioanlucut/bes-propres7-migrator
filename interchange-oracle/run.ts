import { type ChildProcess, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseArgs } from 'util';
import {
  getOnlyDeploymentDir,
  OracleError,
} from '../corpus-oracle/verifyBuild.js';

// The text converter of the last verified production deploy.
const TEXT_COMMIT = 'ebe53cf9df08ae9d1b7fb285724a6becbf456340';
const MAC_SYNC_COMMIT = '17c57e6a3fc0928c850b924eb3a4e75fc00f1f6c';
const EXPORTER_COMMIT = 'be318b4d4b4f827b18761ca64dddd8e600fcf1b9';
const CORPUS_COMMIT = 'e3f17db738937bc329ae5434e139080de0cc4cf3';
const NODE_MAJOR = '24';
const NPM_CACHE =
  process.env.npm_config_cache ?? path.join(os.homedir(), '.npm');
const REPO_ROOT = path.join(import.meta.dirname, '..');

const runGit = (repo: string, ...args: string[]) =>
  spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });

const git = (repo: string, ...args: string[]) => {
  const { status, stdout } = runGit(repo, ...args);

  if (status !== 0) {
    throw new OracleError(`"git ${args[0]}" failed. Is the commit available?`);
  }
  return stdout.trim();
};

const isDirectoryOutsideGit = (dir: string) =>
  Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) &&
  runGit(dir, 'rev-parse', '--git-dir').status !== 0;

const parseOptions = () => {
  const { lyrics = '', report = '' } = parseArgs({
    options: { lyrics: { type: 'string' }, report: { type: 'string' } },
  }).values;

  if (!path.isAbsolute(lyrics)) {
    throw new OracleError(
      'Pass --lyrics <absolute path of a bes-lyrics clone>.',
    );
  }
  if (
    !path.isAbsolute(report) ||
    fs.existsSync(report) ||
    !isDirectoryOutsideGit(path.dirname(report))
  ) {
    throw new OracleError(
      'Pass --report <absolute path of a new file in a folder outside Git>.',
    );
  }
  if (process.versions.node.split('.')[0] !== NODE_MAJOR) {
    throw new OracleError(`Use Node.js ${NODE_MAJOR}, like the deploy.`);
  }
  if (git(REPO_ROOT, 'status', '--porcelain')) {
    throw new OracleError('Commit first: the candidate is the HEAD commit.');
  }
  return { lyrics, report };
};

const listFiles = (dir: string) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

/** Appends a word to the last line of the first song by file name. */
const editOneSong = (dir: string) => {
  const collator = new Intl.Collator('en-US');
  const [file] = listFiles(dir).sort((a, b) =>
    collator.compare(path.basename(a), path.basename(b)),
  );
  fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8').trimEnd()} edited\n`);
};

const countChangedFiles = (dir: string, originalDir: string) =>
  listFiles(dir).filter(
    (file) =>
      !fs
        .readFileSync(file)
        .equals(
          fs.readFileSync(path.join(originalDir, path.relative(dir, file))),
        ),
  ).length;

const createSteps = (workDir: string) => {
  const [home, logs] = ['home', 'logs'].map((name) => {
    const dir = path.join(workDir, name);
    fs.mkdirSync(dir);
    return dir;
  });
  // An allowlist, so no Drive setting or credential of the caller reaches a
  // build. The home is empty, so no user configuration does either.
  const env = {
    PATH: [path.dirname(process.execPath), process.env.PATH].join(
      path.delimiter,
    ),
    HOME: home,
    // Not nested: tsx puts a socket here, whose path has about 100 bytes at most.
    TMPDIR: workDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'Europe/Bucharest',
    CI: 'true',
    CONNECT_TO_G_DRIVE: 'false',
  };
  let child: ChildProcess | undefined;

  return {
    /** Tool output names songs, so it goes to a file and never to the console. */
    run: async (
      name: string,
      cwd: string,
      [command, ...args]: string[],
      extraEnv: Record<string, string> = {},
    ) => {
      console.error(`Step "${name}"`);
      const log = fs.openSync(path.join(logs, `${name}.log`), 'w');
      const status = await new Promise((resolve) => {
        child = spawn(command, args, {
          cwd,
          env: {
            ...env,
            ...extraEnv,
          } as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv,
          stdio: ['ignore', log, log],
          // Its own process group, so an interrupt also stops grandchildren.
          detached: true,
        });
        child.on('error', () => resolve('an error')).on('close', resolve);
      });
      child = undefined;
      fs.closeSync(log);

      if (status !== 0) {
        throw new OracleError(`Step "${name}" failed with exit ${status}.`);
      }
    },
    stop: () => {
      if (child?.pid) {
        process.kill(-child.pid, 'SIGKILL');
      }
    },
  };
};

const runInterchange = async (
  workDir: string,
  lyrics: string,
  run: ReturnType<typeof createSteps>['run'],
) => {
  const candidateCommit = git(REPO_ROOT, 'rev-parse', 'HEAD');
  const [corpusTree, currentTree] = [CORPUS_COMMIT, EXPORTER_COMMIT].map(
    (commit) => git(lyrics, 'rev-parse', '--verify', `${commit}:verified`),
  );

  if (corpusTree !== currentTree) {
    throw new OracleError('The pinned song libraries differ. Check both.');
  }

  const toPath = (name: string) => path.join(workDir, name);
  const extract = async (
    name: string,
    repo: string,
    commit: string,
    ...paths: string[]
  ) => {
    const root = toPath(name);
    fs.mkdirSync(root);
    git(repo, 'archive', '-o', `${root}.tar`, commit, ...paths);
    await run(`${name}-extract`, workDir, [
      ...['tar', '-xf', `${root}.tar`, '-C', root],
    ]);
    return root;
  };
  const extractAndInstall = async (
    ...args: Parameters<typeof extract>
  ): Promise<string> => {
    const root = await extract(...args);
    await run(
      `${args[0]}-install`,
      root,
      ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
      { npm_config_cache: NPM_CACHE },
    );
    return root;
  };

  await extract(
    'mac-sync',
    REPO_ROOT,
    MAC_SYNC_COMMIT,
    'client-sync-macos/template',
  );
  const text = await extractAndInstall('text', REPO_ROOT, TEXT_COMMIT);
  const json = await extractAndInstall('json', REPO_ROOT, candidateCommit);
  const exporter = await extractAndInstall('exporter', lyrics, EXPORTER_COMMIT);
  const editedExporter = toPath('exporter-edited');
  const songsDir = path.join(exporter, 'verified');
  const editedSongsDir = path.join(editedExporter, 'verified');

  fs.cpSync(exporter, editedExporter, {
    recursive: true,
    verbatimSymlinks: true,
  });
  editOneSong(editedSongsDir);
  // The tool of the library itself writes the new hash.
  await run('edit-hash', editedExporter, ['npm', 'run', 'reprocess:content']);
  if (countChangedFiles(editedSongsDir, songsDir) !== 1) {
    throw new OracleError('The edit must change exactly one song.');
  }

  const exportBundle = async (name: string, root: string) => {
    const bundle = toPath(`${name}.json`);
    await run(name, root, [
      ...['npm', 'run', 'export:propresenter', '--', '--output', bundle],
    ]);
    return bundle;
  };
  const bundle = await exportBundle('bundle', exporter);
  const repeatedBundle = await exportBundle('bundle-repeat', exporter);
  const editedBundle = await exportBundle('bundle-edited', editedExporter);

  if (!fs.readFileSync(bundle).equals(fs.readFileSync(repeatedBundle))) {
    throw new OracleError('Repeated exports differ.');
  }

  /** `previousDir` is a release of the other converter to build upon. */
  const createOutDir = (name: string, previousDir?: string) => {
    const outDir = toPath(`out-${name}`);
    fs.mkdirSync(outDir);
    if (previousDir) {
      const target = path.join(outDir, path.basename(previousDir));
      fs.cpSync(previousDir, target, { recursive: true });
    }
    return outDir;
  };
  const buildFromText = (name: string, dir: string, previousDir?: string) =>
    run(name, text, ['npm', 'run', 'convert:local'], {
      LOCAL_SOURCE_DIR: dir,
      LOCAL_OUT_DIR: createOutDir(name, previousDir),
    });
  const buildFromJson = (name: string, input: string, previousDir?: string) =>
    run(name, json, [
      ...['npm', 'run', 'deploy', '--', '--target', 'local'],
      ...['--input', input, '--out-dir', createOutDir(name, previousDir)],
      ...['--config', path.join(exporter, 'deploy', 'propresenter.json')],
    ]);

  await buildFromText('text-1', songsDir);
  await buildFromText('text-2', songsDir);
  await buildFromJson('json-1', bundle);
  await buildFromJson('json-2', repeatedBundle);
  await buildFromText('text-edited', editedSongsDir);
  await buildFromJson('json-edited', editedBundle);

  const textDir = getOnlyDeploymentDir(toPath('out-text-1'));
  const jsonDir = getOnlyDeploymentDir(toPath('out-json-1'));
  await buildFromJson('text-to-json', bundle, textDir);
  await buildFromJson('text-to-json-edited', editedBundle, textDir);
  await buildFromText('json-to-text', songsDir, jsonDir);
  await buildFromText('json-to-text-edited', editedSongsDir, jsonDir);

  // The decoder of the text converter, compiled by its own toolchain.
  await run('compile-decoder', text, [
    path.join('node_modules', '.bin', 'tsc'),
    ...['--outDir', 'compiled-proto', '--rootDir', 'proto'],
    ...['--module', 'commonjs', '--target', 'es2022', '--esModuleInterop'],
    ...['--skipLibCheck', path.join('proto', 'presentation.ts')],
  ]);
  await run('verify', json, [
    ...['npx', '--no-install', 'tsx', 'interchange-oracle/verify.ts', workDir],
  ]);

  const { passed, ...results } = JSON.parse(
    fs.readFileSync(toPath('results.json'), 'utf8'),
  ) as { passed: boolean };

  return {
    passed,
    commits: {
      candidate: candidateCommit,
      textConverter: TEXT_COMMIT,
      macSync: MAC_SYNC_COMMIT,
      exporter: EXPORTER_COMMIT,
      corpus: CORPUS_COMMIT,
    },
    corpusTree,
    corpusEqualsExporterCorpus: corpusTree === currentTree,
    ...results,
  };
};

const main = async () => {
  const options = parseOptions();
  const workDir = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'interchange-'),
  );
  const removeWorkDir = () =>
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });

  try {
    if (!isDirectoryOutsideGit(workDir)) {
      throw new OracleError('The temporary folder must be outside Git.');
    }

    const { run, stop } = createSteps(workDir);
    (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).forEach((signal) =>
      process.once(signal, () => {
        try {
          stop();
        } finally {
          removeWorkDir();
        }
        process.exit(1);
      }),
    );
    const report = await runInterchange(workDir, options.lyrics, run);
    const json = JSON.stringify(report, null, 2);

    fs.writeFileSync(options.report, `${json}\n`, { flag: 'wx' });
    console.log(json);
    process.exitCode = report.passed ? 0 : 1;
  } finally {
    removeWorkDir();
  }
};

try {
  await main();
} catch (error) {
  // Other errors may quote file names or song text.
  console.error(
    error instanceof OracleError
      ? error.message
      : `Unexpected ${(error as Error).name}; details withheld.`,
  );
  process.exitCode = 1;
}
