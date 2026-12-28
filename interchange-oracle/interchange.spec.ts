import { jest } from '@jest/globals';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { getOnlyDeploymentDir } from '../corpus-oracle/verifyBuild.js';
import { createSongFileContent } from '../mocks/deployment.js';
import {
  EXAMPLE_CONFIG_PATH,
  readExampleConfig,
} from '../mocks/exampleChurch.js';
import { Presentation } from '../proto/presentation.js';
import { parsePresentationConfig } from '../src/input/presentationConfig.js';
import { convertSongsToPP7FormatLocally } from '../src/localConverterRunner.js';
import {
  type BundleSong,
  createFakeClient,
  createReleaser,
  type Release,
  type Releaser,
} from './fakeDrive.js';
import { runMacScenario } from './macSync.js';
import {
  addUuidsOfBuild,
  createReleaseVerifier,
  runReleaseControls,
  runReleaseMatrix,
} from './releaseMatrix.js';

const ROOT = path.join(import.meta.dirname, '..');
const SYNC_DIR = path.join(ROOT, 'client-sync-macos/template');
const PRIVATE_NAME = 'PRIVATE_SENTINEL';
const YEAR = new Date().getFullYear();
const TIMEOUT_MS = 60_000;

const VERIFIER_OPTIONS = {
  macroUuid: '11111111-2222-4333-8444-555555555555',
  codec: Presentation,
  year: YEAR,
};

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

const EDITED_SONGS = SONGS.map((song, index) =>
  index === 0
    ? {
        ...song,
        contentHash: 'abcdef',
        sections: [
          song.sections[0],
          { id: 'c', text: `${song.sections[1].text} edited` },
        ],
      }
    : song,
);

describe('interchange oracle', () => {
  let tempDir: string;
  let v1Dir: string;
  let editedDir: string;
  let usedUuids: Set<string>;

  const buildFromText = async (name: string, songs: BundleSong[]) => {
    const sourceDir = path.join(tempDir, `${name}-songs`);
    const baseLocalDir = path.join(tempDir, name);
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(baseLocalDir);
    songs.forEach(({ id, fileName, contentHash, sections }) =>
      fs.writeFileSync(
        path.join(sourceDir, fileName),
        createSongFileContent(id, contentHash, sections[1].text),
      ),
    );
    await convertSongsToPP7FormatLocally({
      sourceDir,
      baseLocalDir,
      config: parsePresentationConfig(readExampleConfig(), YEAR),
    });
    return getOnlyDeploymentDir(baseLocalDir);
  };

  const createRelease = () =>
    createReleaser({ configPath: EXAMPLE_CONFIG_PATH, workDir: tempDir });

  const toMatrix = (release: Releaser = createRelease()) => ({
    ...VERIFIER_OPTIONS,
    baseDir: v1Dir,
    editedDir,
    songs: SONGS,
    editedSongs: EDITED_SONGS,
    usedUuids,
    release,
  });

  /** Changes what a release reports, like a broken deploy command would. */
  const damageReleases = (
    change: (release: Release) => Partial<Release>,
  ): Releaser => {
    const release = createRelease();
    return async (options) => {
      const result = await release(options);
      return { ...result, ...change(result) };
    };
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-interchange-'));
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
    v1Dir = await buildFromText('v1', SONGS);
    editedDir = await buildFromText('edited', EDITED_SONGS);
    usedUuids = new Set();
    [v1Dir, editedDir].forEach((dir) =>
      addUuidsOfBuild(dir, VERIFIER_OPTIONS, usedUuids),
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('releases', () => {
    it(
      'contain exactly the expected changes on top of a text release',
      async () => {
        const cases = await runReleaseMatrix(toMatrix());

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
          'run with the partial folder outside the root',
          'failed manifest upload',
          'plain run after a failed manifest upload',
          'forced run after a failed manifest upload',
        ]);
        expect(cases.filter(({ mismatches }) => mismatches.length)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it(
      'fail when an unchanged library ships a song',
      async () => {
        const manifestPath = path.join(v1Dir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        manifest.inventory[3].contentHash = 'ffffff';
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));

        const [unchanged] = await runReleaseMatrix(toMatrix());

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
      'fail in every case, also a failed one, with a wrong upload or folder',
      async () => {
        const extraFolder = { name: PRIVATE_NAME, files: new Map() };
        const cases = await runReleaseMatrix(
          toMatrix(
            damageReleases(({ published, staged }) => ({
              duplicateUploads: 1,
              misplacedUploads: 1,
              published: [...published, extraFolder, extraFolder],
              staged: [...(staged ?? []), extraFolder, extraFolder],
            })),
          ),
        );

        expect(cases).toHaveLength(18);
        cases.forEach(({ mismatches }) =>
          expect(mismatches).toEqual(
            expect.arrayContaining([
              'drive: uploaded a file twice',
              'drive: uploaded a file outside the new folder',
              'drive: published several folders',
              'staging: wrote several folders',
            ]),
          ),
        );
        expect(JSON.stringify(cases)).not.toContain(PRIVATE_NAME);
      },
      TIMEOUT_MS,
    );

    it(
      'fail when a rejected library leaves an empty output folder',
      async () => {
        const cases = await runReleaseMatrix(
          toMatrix(damageReleases(({ staged }) => ({ staged: staged ?? [] }))),
        );

        expect(cases.filter(({ mismatches }) => mismatches.length)).toEqual(
          ['duplicate ID', 'duplicate output name'].map((name) => ({
            name,
            songs: 0,
            removals: null,
            mismatches: ['staging: created the output folder'],
          })),
        );
      },
      TIMEOUT_MS,
    );

    it.each<[string, unknown]>([
      ['no JSON', PRIVATE_NAME],
      ['an object with a length', { length: PRIVATE_NAME }],
      ['a text', JSON.stringify(PRIVATE_NAME)],
      ['numbers', [1]],
      ['null', null],
    ])(
      'report no content of a removal list with %s',
      async (_case, content) => {
        const removals = Buffer.from(
          content === PRIVATE_NAME ? PRIVATE_NAME : JSON.stringify(content),
        );
        const cases = await runReleaseMatrix(
          toMatrix(
            damageReleases(({ published }) => ({
              published: published.map(({ name, files }) => ({
                name,
                files: new Map(
                  [...files].map(([file, bytes]) => [
                    file,
                    file === 'songsToBeDeleted.json' ? removals : bytes,
                  ]),
                ),
              })),
            })),
          ),
        );

        expect(cases.find(({ name }) => name === 'renamed song')).toEqual({
          name: 'renamed song',
          songs: 1,
          removals: null,
          mismatches: [
            'drive: bytes differ from staging',
            'drive: removal list is malformed',
          ],
        });
        expect(JSON.stringify(cases)).not.toContain(PRIVATE_NAME);
      },
      TIMEOUT_MS,
    );

    it(
      'are rejected for each kind of damage and nothing else',
      async () => {
        const controls = await runReleaseControls(toMatrix());

        expect(controls).toHaveLength(16);
        expect(controls.filter(({ rejected }) => !rejected)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it('cannot replay the UUIDs of their reference', () => {
      const [{ id, contentHash }] = EDITED_SONGS;
      const row = { id, fileName: 'Song A.txt', contentHash };
      const name = `${YEAR}-01-01-00:00:00`;
      const reference = path.join(editedDir, 'Song A.pro');
      const files = new Map([
        [
          'manifest.json',
          Buffer.from(JSON.stringify({ inventory: [row], updatedOn: name })),
        ],
        ['Song A.pro', fs.readFileSync(reference)],
      ]);

      expect(
        createReleaseVerifier({ ...VERIFIER_OPTIONS, usedUuids })(
          {
            failed: false,
            driveClients: 0,
            duplicateUploads: 0,
            misplacedUploads: 0,
            staged: [{ name, files }],
            published: [],
          },
          {
            inventory: [row],
            songs: [{ fileName: row.fileName, reference }],
            driveClients: 0,
          },
        ),
      ).toContain('song: uuid: UUID is not fresh');
    });
  });

  describe('fake Drive', () => {
    it('counts a repeated upload, also when the first one failed', async () => {
      const { client, counts } = createFakeClient([], 'B');
      const create = (name: string, parent: string) =>
        client.files.create({
          requestBody: { name, parents: [parent] },
          media: { body: Readable.from(Buffer.from('ANY')) },
        });
      await create('ANY_FOLDER', 'FAKE_ROOT');

      await create('A', '0');
      await expect(create('B', '0')).rejects.toThrow('rejects this upload');
      expect(counts.duplicateUploads).toBe(0);
      await create('A', '0');
      await expect(create('B', '0')).rejects.toThrow('rejects this upload');
      expect(counts).toEqual({ duplicateUploads: 2, misplacedUploads: 0 });
    });

    it('counts uploads outside the new folder and changes no earlier one', async () => {
      const earlier = {
        name: 'ANY_FOLDER',
        files: new Map([['manifest.json', Buffer.from('EARLIER')]]),
      };
      const drive = [earlier];
      const { client, counts } = createFakeClient(drive, 'manifest.json');
      const create = (name: string, parents?: string[]) =>
        client.files.create({
          requestBody: { name, parents },
          media: { body: Readable.from(Buffer.from('ANY')) },
        });

      await create('manifest.json', ['0']);
      await create('Song A.pro', ['0']);
      await create('Song A.pro', ['UNKNOWN_FOLDER']);
      await create('Song A.pro');
      await create('NEW_FOLDER', ['FAKE_ROOT']);
      await create('Song A.pro', ['1', '0']);
      await create('Song A.pro', ['1']);

      expect(counts).toEqual({ duplicateUploads: 0, misplacedUploads: 5 });
      expect([...earlier.files]).toEqual([
        ['manifest.json', Buffer.from('EARLIER')],
      ]);
      expect([...drive[1].files.keys()]).toEqual(['Song A.pro']);
    });

    it.each(['9999-01-01-00:00:00', PRIVATE_NAME.toLowerCase()])(
      'does not wait forever for a release after %s',
      async (name) => {
        await expect(
          createRelease()({
            songs: SONGS,
            drive: [{ name, files: new Map() }],
          }),
        ).rejects.toThrow('A fake Drive folder is not from the past.');
      },
    );
  });

  describe('presentation Mac', () => {
    const CHANGE_STEP = 'songs edited, renamed and removed';
    const REMOVAL_STEP = 'pending song removed';

    const buildV2 = async () => {
      const { stagingDir } = await createRelease()({ songs: SONGS });
      return stagingDir;
    };

    const runScenario = async (
      options: {
        syncDir?: string;
        v2Dir?: string;
        release?: Releaser;
      } = {},
    ) =>
      runMacScenario({
        ...toMatrix(options.release),
        syncDir: options.syncDir ?? SYNC_DIR,
        workDir: tempDir,
        v2Dir: options.v2Dir ?? (await buildV2()),
        v2RepeatDir: await buildV2(),
      });

    /** Runs the real script, then changes the state that it wrote. */
    const createChangedSync = (python: string) => {
      const syncDir = path.join(tempDir, 'changed-sync');
      fs.mkdirSync(syncDir);
      fs.writeFileSync(
        path.join(syncDir, 'sync-via-gdrive.sh'),
        `#!/bin/bash
"${SYNC_DIR}/sync-via-gdrive.sh" "$@" || exit 1
while [ "$1" != "--state-dir" ]; do shift; done
python3 - "$2/state.json" << 'EOF'
import json, os, sys
path = sys.argv[1]
state = json.load(open(path))
${python}
json.dump(state, open(path, 'w'))
EOF
`,
        { mode: 0o755 },
      );
      return syncDir;
    };

    it(
      'keeps new files pending until the library holds their UUIDs',
      async () => {
        const steps = await runScenario();

        expect(steps).toEqual(
          [
            ['text release already in library', 0],
            ['JSON release over text library', 4],
            ['JSON release imported', 0],
            ['repeated JSON release', 4],
            ['repeated JSON release imported', 0],
            [CHANGE_STEP, 2],
            [REMOVAL_STEP, 1],
          ].map(([name, pending]) => ({ name, pending, mismatches: [] })),
        );
      },
      TIMEOUT_MS,
    );

    it(
      'fails when a release repeats the UUIDs of the library',
      async () => {
        const v2Dir = await buildV2();
        SONGS.forEach(({ fileName }) => {
          const name = fileName.replace('.txt', '.pro');
          fs.copyFileSync(path.join(v1Dir, name), path.join(v2Dir, name));
        });

        const steps = await runScenario({ v2Dir });

        expect(
          steps.find(({ name }) => name === 'JSON release over text library')
            ?.mismatches,
        ).toEqual(['pending: files differ', 'state: songs differ']);
      },
      TIMEOUT_MS,
    );

    it(
      'fails when a changed release fails or publishes nothing',
      async () => {
        const failing = await runScenario({
          release: damageReleases(() => ({ failed: true })),
        });
        const empty = await runScenario({
          release: damageReleases(() => ({ published: [] })),
        });

        [CHANGE_STEP, REMOVAL_STEP].forEach((stepName) => {
          const getMismatches = (steps: typeof failing) =>
            steps.find(({ name }) => name === stepName)?.mismatches;
          expect(getMismatches(failing)).toEqual([
            'release: command: result differs',
          ]);
          expect(getMismatches(empty)).toEqual(
            expect.arrayContaining([
              'release: drive: published no folder',
              'pending: files differ',
              'state: songs differ',
            ]),
          );
        });
      },
      TIMEOUT_MS,
    );

    it(
      'fails when the script does nothing',
      async () => {
        const syncDir = path.join(tempDir, 'idle-sync');
        fs.mkdirSync(syncDir);
        fs.writeFileSync(
          path.join(syncDir, 'sync-via-gdrive.sh'),
          '#!/bin/bash\n',
          { mode: 0o755 },
        );

        const steps = await runScenario({ syncDir });

        expect(steps).toHaveLength(7);
        steps.forEach(({ mismatches }) =>
          expect(mismatches).toContain('state: songs differ'),
        );
      },
      TIMEOUT_MS,
    );

    it.each([
      [
        'names a wrong destination of a rename',
        `if state['old_titles']: state['old_titles'][0][1] = '${PRIVATE_NAME}'`,
        ['state: old titles differ'],
      ],
      [
        'swaps the status of two pending songs',
        `songs = [s for s in state['songs'].values() if s['status'] == 'staged']
if len(songs) == 2:
    songs[0]['last_status'], songs[1]['last_status'] = songs[1]['last_status'], songs[0]['last_status']`,
        ['state: songs differ'],
      ],
      [
        'loses the record of a song',
        `if state['old_titles']: state['songs'].popitem()`,
        ['state: songs differ'],
      ],
    ])(
      'fails when the state %s',
      async (_case, python, mismatches) => {
        const steps = await runScenario({ syncDir: createChangedSync(python) });

        expect(steps.find(({ name }) => name === CHANGE_STEP)).toEqual({
          name: CHANGE_STEP,
          pending: 2,
          mismatches,
        });
        expect(JSON.stringify(steps)).not.toContain(PRIVATE_NAME);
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
