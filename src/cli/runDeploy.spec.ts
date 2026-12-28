import { jest } from '@jest/globals';
import type { drive_v3 } from '@googleapis/drive';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import {
  EXAMPLE_BUNDLE_PATH,
  EXAMPLE_CONFIG_PATH,
  readExampleBundle,
} from '../../mocks/exampleChurch.js';
import { Presentation } from '../../proto/presentation.js';
import type { createGDriveClient } from '../gDriveClient.js';
import { runDeploy } from './runDeploy.js';
import { toSafeErrorMessage } from './safeErrorMessage.js';

type CreateRequest = {
  requestBody: { name: string; parents: string[] };
  media: { body?: fs.ReadStream };
};

const ROOT = path.join(import.meta.dirname, '../..');
// Already the next year in Bucharest, but not in UTC.
const STARTED_AT = new Date('2030-12-31T22:30:00Z');
const DEPLOYMENT_DIR = '2031-01-01-00:30:00';
const PREVIOUS_DIR = '2030-12-24-10:00:00';
const ROOT_ID = 'EXPLICIT_ROOT_ID';
const EXAMPLE_FILES = ['Bells over the Harbor.pro', 'Lantern on the Water.pro'];
const CLI_TIMEOUT_MS = 60_000;

const LOCAL_ENV = { TZ: 'Europe/Bucharest' };
const REMOTE_ENV = {
  ...LOCAL_ENV,
  CONNECT_TO_G_DRIVE: 'true',
  GDRIVE_ROOT_FOLDER_ID: ROOT_ID,
  GDRIVE_BES_CLIENT_ID: 'ANY_CLIENT_ID',
  GDRIVE_BES_CLIENT_SECRET: 'ANY_CLIENT_SECRET',
  GDRIVE_BES_CLIENT_REFRESH_TOKEN: 'ANY_REFRESH_TOKEN',
};

describe('runDeploy', () => {
  let tempDir: string;
  let outDir: string;
  let uploads: { name: string; parent: string }[];
  let uploadedContent: Map<string, Buffer>;
  let afterFolderCreated: () => void;
  let mockListFiles: jest.Mock<() => Promise<unknown>>;
  let mockCreateDriveClient: jest.Mock<typeof createGDriveClient>;

  const writeInput = (name: string, content: string | Buffer) => {
    const filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, content);
    return filePath;
  };

  const toArgs = (options: Record<string, string | undefined> = {}) =>
    Object.entries({
      input: EXAMPLE_BUNDLE_PATH,
      config: EXAMPLE_CONFIG_PATH,
      'out-dir': outDir,
      target: 'local',
      ...options,
    }).flatMap(([name, value]) =>
      value === undefined ? [] : [`--${name}`, value],
    );

  const deploy = (args: string[], env: Record<string, string> = LOCAL_ENV) =>
    runDeploy({ args, env, createDriveClient: mockCreateDriveClient });

  const listStaging = () =>
    fs.readdirSync(path.join(outDir, DEPLOYMENT_DIR)).sort();

  const expectNoEffects = () => {
    expect(fs.existsSync(outDir)).toBe(false);
    expect(mockCreateDriveClient).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
  };

  const mockPreviousRelease = (inventory: unknown[]) => {
    mockListFiles.mockResolvedValue({
      data: { files: [{ id: 'ANY', name: PREVIOUS_DIR }] },
    });
    return { data: { updatedOn: PREVIOUS_DIR, inventory } };
  };

  let previousManifest: { data: unknown };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-deploy-'));
    outDir = path.join(tempDir, 'out');
    uploads = [];
    uploadedContent = new Map();
    afterFolderCreated = () => undefined;
    previousManifest = { data: undefined };
    mockListFiles = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ data: { files: [] } });
    mockCreateDriveClient = jest.fn<typeof createGDriveClient>(
      () =>
        ({
          files: {
            create: async ({ requestBody, media }: CreateRequest) => {
              const { name, parents } = requestBody;
              if (media.body) {
                // Like the real client, without a listener for source errors.
                const received = media.body.pipe(new PassThrough());
                uploadedContent.set(
                  name,
                  Buffer.concat(await received.toArray()),
                );
              } else {
                afterFolderCreated();
              }
              uploads.push({ name, parent: parents[0] });
              return { data: { id: 'NEW_FOLDER_ID', name } };
            },
            list: mockListFiles,
            get: async () => previousManifest,
          },
        }) as unknown as drive_v3.Drive,
    );
    // Streams and file-system callbacks rely on the real versions of these.
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(STARTED_AT);
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('local target', () => {
    it('writes the songs with the settings of the given church', async () => {
      await deploy(toArgs());

      expect(listStaging()).toEqual([...EXAMPLE_FILES, 'manifest.json']);
      const presentation = Presentation.decode(
        fs.readFileSync(path.join(outDir, DEPLOYMENT_DIR, EXAMPLE_FILES[1])),
      );
      expect(presentation).toMatchObject({
        name: 'Lantern on the Water',
        category: 'Harbor Worship 2031',
        ccli: {
          publisher: 'Harbor Chapel',
          songTitle: 'Lantern on the Water',
          copyrightYear: 2031,
          album: 'Harbor Songs 2031',
        },
      });
      expect(presentation.cueGroups.map(({ group }) => group?.name)).toEqual([
        'Blank',
        'Chorus',
        'Verse 1',
        'Verse 1',
        'Ending',
      ]);
      expect(presentation.arrangements).toHaveLength(1);
      expect(presentation.arrangements[0].name).toBe('Sunday');
      expect(presentation.arrangements[0].groupIdentifiers).toEqual(
        [0, 2, 3, 1, 2, 3, 1, 4].map(
          (index) => presentation.cueGroups[index].group?.uuid,
        ),
      );
      expect(JSON.stringify(presentation)).not.toMatch(
        /BES|Biserica|3ffd01b7/i,
      );
    });

    it('keeps the original file names in the manifest', async () => {
      await deploy(toArgs());

      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(outDir, DEPLOYMENT_DIR, 'manifest.json'),
            'utf8',
          ),
        ),
      ).toEqual({
        updatedOn: DEPLOYMENT_DIR,
        inventory: [
          {
            id: 'ExampLeSongBeLLs222222',
            fileName: 'Bells over the Harbor.txt',
            contentHash: '3d4e5f',
          },
          {
            id: 'ExampLeSongLantern1111',
            fileName: 'Lantern on the Water.txt',
            contentHash: '0a1b2c',
          },
        ],
      });
    });

    it('never touches Drive, even when the environment asks for it', async () => {
      await deploy(toArgs(), {
        ...REMOTE_ENV,
        LOCAL_OUT_DIR: path.join(tempDir, 'ambient'),
        FORCE_RELEASE_OF_ALL_SONGS: 'true',
      });

      expect(listStaging()).toHaveLength(3);
      expect(mockCreateDriveClient).not.toHaveBeenCalled();
      expect(fs.readdirSync(tempDir)).toEqual(['out']);
    });
  });

  describe('gdrive target', () => {
    const previousInventory = () =>
      readExampleBundle().songs.map(({ id, fileName, contentHash }) => ({
        id,
        fileName,
        contentHash,
      }));

    it('uploads to the given root folder with the given credentials', async () => {
      await deploy(toArgs({ target: 'gdrive' }), REMOTE_ENV);

      expect(mockCreateDriveClient.mock.calls).toEqual([
        [
          {
            clientId: 'ANY_CLIENT_ID',
            clientSecret: 'ANY_CLIENT_SECRET',
            refreshToken: 'ANY_REFRESH_TOKEN',
          },
        ],
      ]);
      expect(uploads[0]).toEqual({ name: DEPLOYMENT_DIR, parent: ROOT_ID });
      expect(uploads.map(({ name }) => name).sort()).toEqual([
        DEPLOYMENT_DIR,
        ...EXAMPLE_FILES,
        'manifest.json',
      ]);
    });

    it('ignores the forced release of the environment', async () => {
      previousManifest = mockPreviousRelease(previousInventory());

      await deploy(toArgs({ target: 'gdrive' }), {
        ...REMOTE_ENV,
        FORCE_RELEASE_OF_ALL_SONGS: 'true',
      });

      expect(mockCreateDriveClient).toHaveBeenCalledTimes(1);
      expect(uploads).toEqual([]);
    });

    it('uploads every song with `--force-all`', async () => {
      previousManifest = mockPreviousRelease(previousInventory());

      await deploy([...toArgs({ target: 'gdrive' }), '--force-all'], {
        ...REMOTE_ENV,
        FORCE_RELEASE_OF_ALL_SONGS: 'false',
      });

      expect(uploads.map(({ name }) => name)).toEqual(
        expect.arrayContaining(EXAMPLE_FILES),
      );
    });

    it('uploads the staged bytes, with the songs after both lists', async () => {
      previousManifest = mockPreviousRelease([]);

      await deploy(toArgs({ target: 'gdrive' }), REMOTE_ENV);

      expect(uploads.slice(0, 3).map(({ name }) => name)).toEqual([
        DEPLOYMENT_DIR,
        'manifest.json',
        'songsToBeDeleted.json',
      ]);
      expect([...uploadedContent.keys()].sort()).toEqual(listStaging());
      uploadedContent.forEach((content, name) => {
        expect(content).toEqual(
          fs.readFileSync(path.join(outDir, DEPLOYMENT_DIR, name)),
        );
      });
    });

    it('fails when Drive fails', async () => {
      mockListFiles.mockRejectedValue(new Error('ANY_DRIVE_ERROR'));

      await expect(
        deploy(toArgs({ target: 'gdrive' }), REMOTE_ENV),
      ).rejects.toThrow('ANY_DRIVE_ERROR');
      expect(uploads).toEqual([]);
    });

    it.each([
      ['CONNECT_TO_G_DRIVE', ['', 'false', 'TRUE', '1', ' true', 'true ']],
      ['GDRIVE_ROOT_FOLDER_ID', ['', ' ', "x' or 'y"]],
      ['GDRIVE_BES_CLIENT_ID', ['', ' ']],
      ['GDRIVE_BES_CLIENT_SECRET', ['', ' ']],
      ['GDRIVE_BES_CLIENT_REFRESH_TOKEN', ['', ' ']],
    ])('requires a valid %s', async (name, values) => {
      const env: Record<string, string> = { ...REMOTE_ENV };
      Reflect.deleteProperty(env, name);

      for (const invalidEnv of [
        env,
        ...values.map((value) => ({ ...env, [name]: value })),
      ]) {
        await expect(
          deploy(toArgs({ target: 'gdrive' }), invalidEnv),
        ).rejects.toThrow(name);
      }
      expectNoEffects();
    });
  });

  describe('invalid invocations', () => {
    it.each<[string, () => string[], RegExp]>([
      ['no arguments', () => [], /--input is required/],
      ['no input', () => toArgs({ input: undefined }), /--input is required/],
      ['an empty input', () => toArgs({ input: '' }), /--input is required/],
      [
        'no config',
        () => toArgs({ config: undefined }),
        /--config is required/,
      ],
      [
        'no output folder',
        () => toArgs({ 'out-dir': undefined }),
        /--out-dir is required/,
      ],
      [
        'a relative output folder',
        () => toArgs({ 'out-dir': './out' }),
        /--out-dir must be an absolute path/,
      ],
      [
        'no target',
        () => toArgs({ target: undefined }),
        /--target is required/,
      ],
      [
        'another target',
        () => toArgs({ target: 'GDRIVE' }),
        /--target must be/,
      ],
      [
        'an unknown flag',
        () => [...toArgs(), '--dry-run'],
        /An option is unknown/,
      ],
      ['a positional', () => [...toArgs(), 'gdrive'], /argument has no option/],
      [
        'a repeated flag',
        () => [...toArgs(), '--target', 'gdrive'],
        /--target must be given only once/,
      ],
      [
        'a flag without its value',
        () => [...toArgs({ target: undefined }), '--target'],
        /argument missing/,
      ],
      [
        'a forced local release',
        () => [...toArgs(), '--force-all'],
        /--force-all needs --target gdrive/,
      ],
      [
        'a value for `--force-all`',
        () => [...toArgs({ target: 'gdrive' }), '--force-all=false'],
        /does not take an argument/,
      ],
    ])('rejects %s', async (_case, getArgs, message) => {
      await expect(deploy(getArgs(), REMOTE_ENV)).rejects.toThrow(message);
      expectNoEffects();
    });

    it.each([undefined, '', ' ', 'Nope/Nope', ':Europe/Bucharest', '+02:00'])(
      'rejects %j as the time zone',
      async (TZ) => {
        const env = { ...REMOTE_ENV, TZ };

        await expect(
          runDeploy({
            args: toArgs({ target: 'gdrive' }),
            env,
            createDriveClient: mockCreateDriveClient,
          }),
        ).rejects.toThrow('TZ must be');
        expectNoEffects();
      },
    );
  });

  describe.each([
    ['local', LOCAL_ENV],
    ['gdrive', REMOTE_ENV],
  ])('invalid files for the %s target', (target, env) => {
    it.each<[string, string | Buffer, RegExp]>([
      ['no text', '', /--input must be a UTF-8 JSON file/],
      ['partial JSON', '{"version": 1, "songs": [', /--input must be a UTF-8/],
      [
        'invalid UTF-8',
        Buffer.from([0x22, 0xff, 0x22]),
        /--input must be a UTF-8 JSON file/,
      ],
      ['no songs', '{"version":1,"songs":[]}', /songs must be a non-empty/],
      [
        'an invalid last song',
        JSON.stringify({
          version: 1,
          songs: [...readExampleBundle().songs, { id: 'Any' }],
        }),
        /songs\[2\] must have exactly/,
      ],
    ])('stages nothing for a bundle with %s', async (_case, text, message) => {
      const input = writeInput('bundle.json', text);

      await expect(deploy(toArgs({ target, input }), env)).rejects.toThrow(
        message,
      );
      expectNoEffects();
    });

    it('stages nothing for an invalid config or a missing file', async () => {
      const config = writeInput('presentation.json', '{"version":1}');

      await expect(deploy(toArgs({ target, config }), env)).rejects.toThrow(
        'The config must have exactly',
      );
      await expect(
        deploy(toArgs({ target, input: path.join(tempDir, 'none') }), env),
      ).rejects.toThrow('ENOENT');
      expectNoEffects();
    });
  });

  it.each(['America/New_York', 'UTC', 'europe/bucharest', 'utc'])(
    'rejects %j when the process runs in Europe/Bucharest',
    async (TZ) => {
      await expect(
        deploy(toArgs({ target: 'gdrive' }), { ...REMOTE_ENV, TZ }),
      ).rejects.toThrow('TZ must be');
      expectNoEffects();
    },
  );

  describe('output', () => {
    // Every value is valid and recognizable, so any leak shows up.
    const PRIVATE_ID = 'SecretSongLeaked111111';
    const PRIVATE_HASH = 'beefed';
    const OLD_ID = 'SecretSongLeaked222222';
    const PRIVATE_BUNDLE = {
      version: 1,
      songs: [
        {
          fileName: 'Secret changed name.txt',
          id: PRIVATE_ID,
          contentHash: PRIVATE_HASH,
          title: 'Secret title',
          sections: [{ id: 'v1', text: 'Secret text' }],
          sequence: ['v1'],
        },
      ],
    };
    const PREVIOUS_MANIFEST = {
      updatedOn: PREVIOUS_DIR,
      inventory: [
        { id: OLD_ID, fileName: 'Secret old name.txt', contentHash: 'dadb0d' },
      ],
    };
    const LEAK = /secret|leaked|beefed|dadb0d|ANY_CLIENT|ANY_REFRESH/i;

    let input: string;
    let output: string[];

    const deployAndReport = async (
      args: string[],
      env: Record<string, string> = LOCAL_ENV,
    ) => {
      try {
        await deploy(args, env);
      } catch (error) {
        output.push(toSafeErrorMessage(error));
      }
      return output.join('\n');
    };

    beforeEach(() => {
      input = writeInput('bundle.json', JSON.stringify(PRIVATE_BUNDLE));
      output = [];
      (['log', 'info', 'warn', 'error'] as const).forEach((method) =>
        jest.spyOn(console, method).mockImplementation((...values) => {
          output.push(...values.map(String));
        }),
      );
    });

    it.each([
      ['a full', false],
      ['an incremental', true],
    ])('holds no song data after %s Drive release', async (_case, hasOld) => {
      if (hasOld) {
        previousManifest = mockPreviousRelease(PREVIOUS_MANIFEST.inventory);
      }

      const text = await deployAndReport(
        toArgs({ target: 'gdrive', input }),
        REMOTE_ENV,
      );

      expect(text).toBe(
        `Finished the gdrive release ${DEPLOYMENT_DIR} of a library with 1 song(s).`,
      );
      expect(uploads.map(({ name }) => name)).toContain(
        'Secret changed name.pro',
      );
      expect(uploads.some(({ name }) => name === 'songsToBeDeleted.json')).toBe(
        hasOld,
      );
    });

    it('holds no song data after an incremental local release', async () => {
      fs.mkdirSync(path.join(outDir, PREVIOUS_DIR), { recursive: true });
      fs.writeFileSync(
        path.join(outDir, PREVIOUS_DIR, 'manifest.json'),
        JSON.stringify(PREVIOUS_MANIFEST),
      );

      expect(await deployAndReport(toArgs({ input }))).toBe(
        `Finished the local release ${DEPLOYMENT_DIR} of a library with 1 song(s).`,
      );
      expect(listStaging()).toContain('Secret changed name.pro');
    });

    it.each([
      [{ status: 403 }, '403'],
      [{ code: '404' }, '404'],
      [{ code: 'ECONNRESET' }, 'ECONNRESET'],
      [{ code: 'ENOTFOUND' }, 'ENOTFOUND'],
      [{ code: 'SECRET_LEAKED' }, 'unknown cause'],
      [{ code: 'ESECRET' }, 'unknown cause'],
      [{ code: ['ESECRET'] }, 'unknown cause'],
      [{ code: ['ECONNRESET'] }, 'unknown cause'],
      [{ status: [403] }, 'unknown cause'],
      [{ status: 40312345 }, 'unknown cause'],
      [{ code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' }, 'unknown cause'],
      [{ code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' }, 'unknown cause'],
      [{}, 'unknown cause'],
    ])('reports a Drive failure with %j only as %s', async (details, cause) => {
      mockListFiles.mockRejectedValue(
        Object.assign(new Error('Secret ANY_CLIENT_SECRET'), details, {
          config: { headers: { authorization: 'Secret' } },
        }),
      );

      const text = await deployAndReport(
        toArgs({ target: 'gdrive', input }),
        REMOTE_ENV,
      );

      expect(text).toContain(`The release failed (${cause}).`);
      expect(text).not.toMatch(LEAK);
    });

    // An unhandled stream error would fail the test and crash the command.
    it.each([
      'manifest.json',
      'songsToBeDeleted.json',
      'Secret changed name.pro',
    ])(
      'reports that the staged %s is missing without its path',
      async (name) => {
        previousManifest = mockPreviousRelease(PREVIOUS_MANIFEST.inventory);
        afterFolderCreated = () =>
          fs.rmSync(path.join(outDir, DEPLOYMENT_DIR, name));

        const text = await deployAndReport(
          toArgs({ target: 'gdrive', input }),
          REMOTE_ENV,
        );

        expect(text).toContain('The release failed (ENOENT).');
        expect(text).not.toMatch(LEAK);
        expect(text).not.toContain(outDir);
        expect(uploadedContent.has(name)).toBe(false);
      },
    );

    it.each<[string, () => string[], string]>([
      [
        'an unexpected argument',
        () => [...toArgs(), 'Secret name.txt'],
        'An option is unknown',
      ],
      [
        'an unknown option',
        () => [...toArgs(), '--secret'],
        'An option is unknown',
      ],
      [
        'an option without its value',
        () => [...toArgs({ target: undefined }), '--target'],
        "Option '--target <value>' argument missing",
      ],
      [
        'a missing file',
        () => toArgs({ input: path.join(tempDir, 'Secret.json') }),
        '--input cannot be read (ENOENT)',
      ],
      [
        'invalid JSON',
        () => toArgs({ input: writeInput('bad.json', '{"Secret') }),
        '--input must be a UTF-8 JSON file',
      ],
      [
        'an invalid field',
        () =>
          toArgs({
            input: writeInput(
              'bad.json',
              JSON.stringify({ version: 1, songs: [{ Secret: 'Secret' }] }),
            ),
          }),
        'songs[0] must have exactly',
      ],
    ])('explains %s without its value', async (_case, getArgs, message) => {
      const text = await deployAndReport(getArgs());

      expect(text).toContain(message);
      expect(text).not.toMatch(LEAK);
    });
  });

  // Only a real process shows that the script reads no `.env` file.
  describe('npm run deploy', () => {
    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync('npm', ['run', 'deploy', '--', ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          PATH: [path.dirname(process.execPath), process.env.PATH].join(
            path.delimiter,
          ),
          HOME: process.env.HOME,
          ...env,
        } as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv,
      });

    it(
      'deploys the example church locally',
      () => {
        const { status } = run(toArgs(), LOCAL_ENV);

        expect(status).toBe(0);
        const [deploymentDir, ...others] = fs.readdirSync(outDir);
        expect(others).toEqual([]);
        expect(fs.readdirSync(path.join(outDir, deploymentDir)).sort()).toEqual(
          [...EXAMPLE_FILES, 'manifest.json'],
        );
      },
      CLI_TIMEOUT_MS,
    );

    it(
      'rejects a time zone that Node.js would replace silently',
      () => {
        const { status, stderr } = run(toArgs(), { TZ: 'Nope/Nope' });

        expect(status).toBe(1);
        expect(stderr).toContain('TZ must be');
        expect(fs.existsSync(outDir)).toBe(false);
      },
      CLI_TIMEOUT_MS,
    );

    it.each(['europe/bucharest', 'utc'])(
      'stages nothing for the wrong case in %s',
      (TZ) => {
        const { status, stderr } = run(toArgs(), { TZ });

        expect(status).toBe(1);
        expect(stderr).toContain('TZ must be');
        expect(fs.existsSync(outDir)).toBe(false);
      },
      CLI_TIMEOUT_MS,
    );

    it.each(['Asia/Tokyo', 'US/Pacific', 'Asia/Kolkata', 'GMT'])(
      'uses the time and year of %s',
      (TZ) => {
        const now = () =>
          new Intl.DateTimeFormat('sv-SE', {
            timeZone: TZ,
            dateStyle: 'short',
            timeStyle: 'medium',
          })
            .format(jest.getRealSystemTime())
            .replace(' ', '-');

        const before = now();
        const { status } = run(toArgs(), { TZ });
        const after = now();

        expect(status).toBe(0);
        const [deploymentDir] = fs.readdirSync(outDir);
        expect([before, deploymentDir, after].sort()).toEqual([
          before,
          deploymentDir,
          after,
        ]);
        expect(
          Presentation.decode(
            fs.readFileSync(path.join(outDir, deploymentDir, EXAMPLE_FILES[0])),
          ).ccli?.copyrightYear,
        ).toBe(Number(deploymentDir.slice(0, 4)));
      },
      CLI_TIMEOUT_MS,
    );

    it(
      'withholds the content of a damaged previous manifest',
      () => {
        fs.mkdirSync(path.join(outDir, PREVIOUS_DIR), { recursive: true });
        fs.writeFileSync(
          path.join(outDir, PREVIOUS_DIR, 'manifest.json'),
          'Secret name',
        );

        const { status, stdout, stderr } = run(toArgs(), LOCAL_ENV);

        expect(status).toBe(1);
        expect(stderr).toContain('The release failed (unknown cause).');
        expect(stdout + stderr).not.toMatch(/Secret|Lantern|Bells|\bat .*:\d/);
      },
      CLI_TIMEOUT_MS,
    );

    it(
      'takes neither the time zone nor the Drive opt-in from `.env` files',
      () => {
        const withoutTimeZone = run(toArgs());
        const withoutOptIn = run(toArgs({ target: 'gdrive' }), LOCAL_ENV);

        expect(withoutTimeZone.status).toBe(1);
        expect(withoutTimeZone.stderr).toContain('TZ must be');
        expect(withoutOptIn.status).toBe(1);
        expect(withoutOptIn.stderr).toContain('CONNECT_TO_G_DRIVE');
        expect(fs.existsSync(outDir)).toBe(false);
      },
      CLI_TIMEOUT_MS,
    );
  });
});
