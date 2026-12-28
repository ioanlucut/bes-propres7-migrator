import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { comparePresentations } from './corpus-oracle/comparePresentations.js';
import { getOnlyDeploymentDir } from './corpus-oracle/verifyBuild.js';
import { createSongFileContent } from './mocks/deployment.js';
import { Presentation } from './proto/presentation.js';

const ROOT = import.meta.dirname;
const COMPILE_TIMEOUT_MS = 120_000;
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

// Jest loads modules in its own way, so only real processes can prove that
// Node.js accepts the generated CommonJS code next to the ESM application.
describe('runner', () => {
  let tempDir: string;
  let compiledDir: string;

  const run = (cwd: string, command: string, args: string[], env = {}) => {
    const { status, stdout, stderr } = spawnSync(command, args, {
      cwd,
      encoding: 'utf8',
      // An allowlist, so no Drive setting or credential can reach the runner.
      env: {
        PATH: [path.dirname(process.execPath), process.env.PATH].join(
          path.delimiter,
        ),
        HOME: process.env.HOME,
        TZ: process.env.TZ,
        CONNECT_TO_G_DRIVE: 'false',
        ...env,
      } as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv,
    });

    if (status !== 0) {
      throw new Error(`Exit ${status}: ${stdout}${stderr}`);
    }
  };

  const convert = (
    name: string,
    cwd: string,
    command: string,
    args: string[],
  ) => {
    const outputRoot = path.join(tempDir, name);
    fs.mkdirSync(outputRoot);
    run(cwd, command, args, {
      LOCAL_SOURCE_DIR: path.join(tempDir, 'songs'),
      LOCAL_OUT_DIR: outputRoot,
    });
    const deploymentDir = getOnlyDeploymentDir(outputRoot);

    expect(fs.readdirSync(deploymentDir).sort()).toEqual([
      'Song A.pro',
      'manifest.json',
    ]);
    return Presentation.decode(
      fs.readFileSync(path.join(deploymentDir, 'Song A.pro')),
    );
  };

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-migrator-runner-'));
    compiledDir = path.join(tempDir, 'compiled');
    fs.mkdirSync(path.join(tempDir, 'songs'));
    fs.writeFileSync(
      path.join(tempDir, 'songs', 'Song A.txt'),
      createSongFileContent('A', '1'),
    );
    run(ROOT, process.execPath, [TSC, '--outDir', compiledDir]);
    fs.symlinkSync(
      path.join(ROOT, 'node_modules'),
      path.join(compiledDir, 'node_modules'),
    );
  }, COMPILE_TIMEOUT_MS);

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it(
    'converts the same songs from the sources and from the compiled output',
    () => {
      const mismatches = new Map<string, number>();
      const fromSources = convert('sources', ROOT, 'npm', [
        'run',
        'convert:local',
      ]);
      const fromCompiled = convert('output', compiledDir, process.execPath, [
        'runner.js',
      ]);

      comparePresentations(fromSources, fromCompiled, mismatches);

      expect(fromSources.name).toBe('Song A');
      expect(fromSources.cues).toHaveLength(3);
      expect([...mismatches]).toEqual([]);
    },
    COMPILE_TIMEOUT_MS,
  );

  it.each([
    ['package.json', 'module'],
    [path.join('proto', 'package.json'), 'commonjs'],
  ])('compiles the module boundary of %s', (file, type) => {
    expect(
      JSON.parse(fs.readFileSync(path.join(compiledDir, file), 'utf8')),
    ).toMatchObject({ type });
  });
});
