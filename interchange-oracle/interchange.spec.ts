import { jest } from '@jest/globals';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getOnlyDeploymentDir } from '../corpus-oracle/verifyBuild.js';
import { createSongFileContent } from '../mocks/deployment.js';
import {
  EXAMPLE_CONFIG_PATH,
  readExampleConfig,
} from '../mocks/exampleChurch.js';
import { Presentation } from '../proto/presentation.js';
import { parsePresentationConfig } from '../src/input/presentationConfig.js';
import { convertSongsToPP7FormatLocally } from '../src/localConverterRunner.js';
import { type BundleSong, createReleaser } from './fakeDrive.js';
import { runMacScenario } from './macSync.js';
import { runReleaseControls, runReleaseMatrix } from './releaseMatrix.js';

const ROOT = path.join(import.meta.dirname, '..');
const MACRO_UUID = '11111111-2222-4333-8444-555555555555';
const YEAR = new Date().getFullYear();
const TIMEOUT_MS = 60_000;

const SONGS: BundleSong[] = ['A', 'B', 'C', 'D'].map((letter, index) => {
  const id = `ExampLeSong${letter.repeat(11)}`;
  return {
    fileName: `Song ${letter}.txt`,
    id,
    contentHash: `0a1b2${index}`,
    title: `Song ${id}`,
    sections: [
      { id: 'v1', text: `Verse of ${id}` },
      { id: 'c', text: `Chorus of ${id}` },
    ],
    sequence: ['v1', 'c'],
  };
});

describe('interchange oracle', () => {
  let tempDir: string;
  let v1Dir: string;

  const createRelease = () =>
    createReleaser({ configPath: EXAMPLE_CONFIG_PATH, workDir: tempDir });

  const runMatrix = () =>
    runReleaseMatrix({
      baseDir: v1Dir,
      songs: SONGS,
      release: createRelease(),
      macroUuid: MACRO_UUID,
      codec: Presentation,
    });

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-interchange-'));
    const sourceDir = path.join(tempDir, 'songs');
    const baseLocalDir = path.join(tempDir, 'v1');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(baseLocalDir);
    SONGS.forEach(({ id, fileName, contentHash }) =>
      fs.writeFileSync(
        path.join(sourceDir, fileName),
        createSongFileContent(id, contentHash),
      ),
    );
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
    await convertSongsToPP7FormatLocally({
      sourceDir,
      baseLocalDir,
      config: parsePresentationConfig(readExampleConfig(), YEAR),
    });
    v1Dir = getOnlyDeploymentDir(baseLocalDir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it(
    'releases exactly the expected changes on top of a text release',
    async () => {
      const cases = await runMatrix();

      expect(cases.map(({ name }) => name)).toEqual([
        'unchanged library',
        'added song',
        'edited song',
        'renamed song',
        'deleted and edited song',
        'only a deleted song',
        'renamed to the name of a deleted song',
        'first release',
        'forced release',
        'duplicate ID',
        'duplicate output name',
        'failed song upload',
        'plain run after a failed song upload',
        'forced run after a failed song upload',
        'run after deleting the partial folder',
        'failed manifest upload',
        'plain run after a failed manifest upload',
        'forced run after a failed manifest upload',
      ]);
      expect(cases.filter(({ mismatches }) => mismatches.length)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'reports an unintended release',
    async () => {
      const manifestPath = path.join(v1Dir, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.inventory[3].contentHash = 'ffffff';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));

      const [unchanged] = await runMatrix();

      expect(unchanged).toEqual({
        name: 'unchanged library',
        songs: 1,
        removals: 0,
        mismatches: [
          'drive: published a folder',
          'staging: files differ',
          'staging: removal list differs',
        ],
      });
    },
    TIMEOUT_MS,
  );

  it(
    'rejects every damaged release',
    async () => {
      const controls = await runReleaseControls({
        baseDir: v1Dir,
        songs: SONGS,
        release: createRelease(),
        macroUuid: MACRO_UUID,
        codec: Presentation,
      });

      expect(controls).toHaveLength(7);
      expect(controls.filter(({ rejected }) => !rejected)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  describe('presentation Mac', () => {
    const buildV2 = async () => {
      const { stagingDir } = await createRelease()({ songs: SONGS });
      return stagingDir;
    };

    const runScenario = (v2Dir: string, v2RepeatDir: string) =>
      runMacScenario({
        syncDir: path.join(ROOT, 'client-sync-macos/template'),
        workDir: tempDir,
        v1Dir,
        v2Dir,
        v2RepeatDir,
        songs: SONGS,
        release: createRelease(),
      });

    it(
      'keeps new files pending until the library holds their UUIDs',
      async () => {
        const steps = await runScenario(await buildV2(), await buildV2());

        expect(steps).toHaveLength(7);
        expect(steps.filter(({ mismatches }) => mismatches.length)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it(
      'reports releases that repeat the UUIDs of the library',
      async () => {
        const v2Dir = await buildV2();
        SONGS.forEach(({ fileName }) => {
          const name = fileName.replace('.txt', '.pro');
          fs.copyFileSync(path.join(v1Dir, name), path.join(v2Dir, name));
        });

        const steps = await runScenario(v2Dir, await buildV2());

        expect(
          steps.find(({ name }) => name === 'JSON release over text library')
            ?.mismatches,
        ).toContain('pending: files differ');
      },
      TIMEOUT_MS,
    );
  });

  it.each([
    ['no arguments', () => []],
    ['a relative clone', () => ['--lyrics', '.', '--report', '/ANY']],
    ['a relative report', () => ['--lyrics', ROOT, '--report', 'report.json']],
    [
      'a report inside a Git checkout',
      () => ['--lyrics', ROOT, '--report', path.join(ROOT, 'report.json')],
    ],
    [
      'an existing report',
      () => ['--lyrics', ROOT, '--report', path.join(v1Dir, 'manifest.json')],
    ],
  ])('starts no build with %s', (_case, getArgs) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'interchange-oracle/run.ts', ...getArgs()],
      { cwd: ROOT, encoding: 'utf8' },
    );

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toMatch(/^Pass --(lyrics|report) /);
    expect(stderr).not.toContain(ROOT);
  });
});
