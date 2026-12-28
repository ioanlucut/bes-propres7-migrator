import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createSongFileContent,
  deploymentConfigFixture,
} from '../mocks/deployment.js';

type CreateRequest = {
  requestBody: { name: string; mimeType: string; parents: string[] };
  media: { mimeType: string; body?: fs.ReadStream };
};

type DriveRequest<Request> = (request: Request) => Promise<{ data: unknown }>;

const mockFiles = {
  create: jest.fn<DriveRequest<CreateRequest>>(),
  get: jest.fn<DriveRequest<{ fileId: string; alt?: string }>>(),
  list: jest.fn<DriveRequest<{ q: string }>>(),
};
const mockAuthClient = { setCredentials: jest.fn() };
const mockCreateAuthClient = jest.fn();
const mockCreateDrive = jest.fn();

// The whole Drive client is replaced, so no request or login can happen. These
// tests pin the requests, not how Drive answers them: real OAuth, result pages
// beyond the first and retries are not covered. A release is not atomic, and the
// partial folder a failed one leaves in Drive is current behavior, not a
// guarantee.
jest.unstable_mockModule('@googleapis/drive', () => ({
  auth: {
    OAuth2: function (...args: unknown[]) {
      return mockCreateAuthClient(...args);
    },
  },
  drive: (...args: unknown[]) => mockCreateDrive(...args),
}));

// Static imports run before the replacement above, so this one must wait.
const { convertSongsToPP7FormatRemotely } =
  await import('./gDriveConverterRunner.js');

type DriveEntry = {
  id: string;
  name: string;
  parent: string;
  mimeType: string;
  content: Buffer;
};

type Manifest = {
  updatedOn: string;
  inventory: { id: string; fileName: string; contentHash: string }[];
};

// Literal on purpose: other tools rely on these names, so a rename must fail.
const MANIFEST_FILE_NAME = 'manifest.json';
const SONGS_TO_BE_DELETED_FILE_NAME = 'songsToBeDeleted.json';
const DS_STORE_FILE = '.DS_Store';

const ROOT_ID = 'ANY_ROOT_ID';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const JSON_MIME_TYPE = 'application/json';
const PRO_MIME_TYPE = 'application/octet-stream';
const DEPLOYMENT_DATE = new Date(2024, 3, 9, 17, 18, 5);
const DEPLOYMENT_DIR = '2024-04-09-17:18:05';
const PREVIOUS_DIR = '2024-04-09-17:00:00';
const ANY_ERROR = new Error('ANY_DRIVE_ERROR');

const REMOTE_ENV = {
  GDRIVE_ROOT_FOLDER_ID: ROOT_ID,
  GDRIVE_BES_CLIENT_ID: 'ANY_CLIENT_ID',
  GDRIVE_BES_CLIENT_SECRET: 'ANY_CLIENT_SECRET',
  GDRIVE_BES_CLIENT_REFRESH_TOKEN: 'ANY_REFRESH_TOKEN',
  CONNECT_TO_G_DRIVE: 'true',
};

const toRow = (id: string, contentHash = '1', fileName = `Song ${id}.txt`) => ({
  id,
  fileName,
  contentHash,
});

const SONGS_A_AND_B = [toRow('A'), toRow('B')];

const readStream = async (stream?: fs.ReadStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream ?? []) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

const MAX_EVENT_LOOP_TURNS = 10_000;

const waitFor = async (condition: () => boolean) => {
  for (let turn = 0; !condition(); turn += 1) {
    if (turn === MAX_EVENT_LOOP_TURNS) {
      throw new Error('The awaited condition never became true.');
    }
    await new Promise(setImmediate);
  }
};

// Songs follow the directory scan, whose order is not deterministic.
const withSortedSongs = (uploads: string[]) => [
  ...uploads.filter((name) => !name.endsWith('.pro')),
  ...uploads.filter((name) => name.endsWith('.pro')).sort(),
];

describe('gDriveConverterRunner', () => {
  const originalEnv = process.env;
  let tempDir: string;
  let sourceDir: string;
  let baseLocalDir: string;
  let entries: DriveEntry[];
  let startedUploads: string[];
  let beforeUploadCompletes: (name: string) => Promise<void> | void;

  const writeSong = (id: string, contentHash = '1', name = `Song ${id}.txt`) =>
    fs.writeFileSync(
      path.join(sourceDir, name),
      createSongFileContent(id, contentHash),
    );

  const addEntry = (entry: Omit<DriveEntry, 'id'>) => {
    const id = `ID_${entries.length}`;
    entries.push({ ...entry, id });
    return id;
  };

  const addFolder = (name: string) =>
    addEntry({
      name,
      parent: ROOT_ID,
      mimeType: FOLDER_MIME_TYPE,
      content: Buffer.alloc(0),
    });

  const addManifest = (parent: string, inventory: Manifest['inventory']) =>
    addEntry({
      name: MANIFEST_FILE_NAME,
      parent,
      mimeType: JSON_MIME_TYPE,
      content: Buffer.from(JSON.stringify({ updatedOn: 'ANY', inventory })),
    });

  const addDeployment = (name: string, inventory: Manifest['inventory']) =>
    addManifest(addFolder(name), inventory);

  const deploy = (convert = convertSongsToPP7FormatRemotely) =>
    convert({
      sourceDir,
      baseLocalDir,
      config: deploymentConfigFixture,
    });

  // A fresh module, because the runner keeps its Drive client between runs.
  const importNewRunner = async () => {
    let convert = convertSongsToPP7FormatRemotely;
    await jest.isolateModulesAsync(async () => {
      ({ convertSongsToPP7FormatRemotely: convert } =
        await import('./gDriveConverterRunner.js'));
    });
    expect(convert).not.toBe(convertSongsToPP7FormatRemotely);
    return convert;
  };

  const getUploads = (dir = DEPLOYMENT_DIR) => {
    const folder = entries.find(({ name }) => name === dir);
    return new Map(
      entries
        .filter(({ parent }) => parent === folder?.id)
        .map(({ name, content }) => [name, content]),
    );
  };

  const getUploadedJson = (name: string) =>
    JSON.parse(String(getUploads().get(name)));

  const listStaging = () =>
    fs.readdirSync(path.join(baseLocalDir, DEPLOYMENT_DIR)).sort();

  const readStagedManifest = (): Manifest =>
    JSON.parse(
      fs.readFileSync(
        path.join(baseLocalDir, DEPLOYMENT_DIR, MANIFEST_FILE_NAME),
        'utf8',
      ),
    );

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-migrator-remote-'));
    sourceDir = path.join(tempDir, 'songs');
    baseLocalDir = path.join(tempDir, 'out');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(baseLocalDir);
    writeSong('A');
    writeSong('B');

    process.env = { ...originalEnv, ...REMOTE_ENV };
    Reflect.deleteProperty(process.env, 'FORCE_RELEASE_OF_ALL_SONGS');

    entries = [];
    startedUploads = [];
    beforeUploadCompletes = () => undefined;
    mockCreateAuthClient.mockReturnValue(mockAuthClient);
    mockCreateDrive.mockReturnValue({ files: mockFiles });
    mockFiles.create.mockImplementation(async ({ requestBody, media }) => {
      const { name, mimeType, parents } = requestBody;
      startedUploads.push(name);
      const content = await readStream(media.body);
      await beforeUploadCompletes(name);
      const id = addEntry({ name, mimeType, parent: parents[0], content });
      return { data: { id, name } };
    });
    mockFiles.list.mockImplementation(async ({ q }) => {
      const [, parent, field, value] =
        /^'(.+)' in parents and (mimeType|name) = '(.+)'$/.exec(q) ?? [];
      return {
        data: {
          files: entries.filter(
            (entry) =>
              entry.parent === parent &&
              entry[field as 'mimeType' | 'name'] === value,
          ),
        },
      };
    });
    mockFiles.get.mockImplementation(async ({ fileId, alt }) => {
      const entry = entries.find(({ id }) => id === fileId);
      // Like Drive, answer with the metadata unless the content is requested.
      return {
        data:
          alt === 'media'
            ? JSON.parse(String(entry?.content))
            : { id: entry?.id, name: entry?.name },
      };
    });

    // Streams and file-system callbacks rely on the real versions of these.
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(DEPLOYMENT_DATE);
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.useRealTimers();
    jest.clearAllMocks();
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('full releases', () => {
    it('ships every song without a removal list on the first deployment', async () => {
      await deploy();

      expect(startedUploads.slice(0, 2)).toEqual([
        DEPLOYMENT_DIR,
        MANIFEST_FILE_NAME,
      ]);
      expect(withSortedSongs(startedUploads)).toEqual([
        DEPLOYMENT_DIR,
        MANIFEST_FILE_NAME,
        'Song A.pro',
        'Song B.pro',
      ]);
      expect(entries[0]).toMatchObject({
        parent: ROOT_ID,
        mimeType: FOLDER_MIME_TYPE,
      });
      expect(getUploadedJson(MANIFEST_FILE_NAME)).toEqual({
        updatedOn: DEPLOYMENT_DIR,
        inventory: SONGS_A_AND_B,
      });
    });

    it('ships every song without a removal list when forced', async () => {
      process.env.FORCE_RELEASE_OF_ALL_SONGS = 'true';
      addDeployment(PREVIOUS_DIR, [...SONGS_A_AND_B, toRow('REMOVED')]);

      await deploy();

      expect([...getUploads().keys()].sort()).toEqual([
        'Song A.pro',
        'Song B.pro',
        MANIFEST_FILE_NAME,
      ]);
      expect(mockFiles.get).not.toHaveBeenCalled();
    });

    it('uploads exactly the staged files', async () => {
      await deploy();

      const uploads = getUploads();
      expect([...uploads.keys()].sort()).toEqual(listStaging());
      uploads.forEach((content, name) => {
        expect(content).toEqual(
          fs.readFileSync(path.join(baseLocalDir, DEPLOYMENT_DIR, name)),
        );
      });
    });
  });

  describe('incremental releases', () => {
    it('stages the full manifest but creates nothing in Drive without changes', async () => {
      addDeployment(PREVIOUS_DIR, SONGS_A_AND_B);

      await deploy();

      expect(startedUploads).toEqual([]);
      expect(listStaging()).toEqual([MANIFEST_FILE_NAME]);
      expect(readStagedManifest()).toEqual({
        updatedOn: DEPLOYMENT_DIR,
        inventory: SONGS_A_AND_B,
      });
    });

    it.each([
      {
        change: 'an edited song',
        previous: [toRow('A'), toRow('B', 'OLD_HASH')],
        songs: ['Song B.pro'],
        removed: [],
      },
      {
        change: 'an added song',
        previous: [toRow('A')],
        songs: ['Song B.pro'],
        removed: [],
      },
      {
        change: 'a renamed song',
        previous: [toRow('A'), toRow('B', '1', 'Old name.txt')],
        songs: ['Song B.pro'],
        removed: ['Old name.txt'],
      },
      {
        change: 'a removed song only',
        previous: [...SONGS_A_AND_B, toRow('C')],
        songs: [],
        removed: ['Song C.txt'],
      },
      {
        change: 'a new ID under the same file name',
        previous: [toRow('A'), toRow('OLD_ID', '1', 'Song B.txt')],
        songs: ['Song B.pro'],
        removed: ['Song B.txt'],
      },
      {
        change: 'mixed changes, removals in the order of the previous manifest',
        previous: [toRow('Z'), toRow('A', 'OLD'), toRow('B', '1', 'Old.txt')],
        songs: ['Song A.pro', 'Song B.pro'],
        removed: ['Song Z.txt', 'Old.txt'],
      },
    ])(
      'publishes $change with its removal list',
      async ({ previous, songs, removed }) => {
        addDeployment(PREVIOUS_DIR, previous);

        await deploy();

        const lists = [
          DEPLOYMENT_DIR,
          MANIFEST_FILE_NAME,
          SONGS_TO_BE_DELETED_FILE_NAME,
        ];
        expect(startedUploads.slice(0, 3)).toEqual(lists);
        expect(withSortedSongs(startedUploads)).toEqual([...lists, ...songs]);
        expect(getUploadedJson(SONGS_TO_BE_DELETED_FILE_NAME)).toEqual(removed);
        expect(getUploadedJson(MANIFEST_FILE_NAME).inventory).toEqual(
          SONGS_A_AND_B,
        );
        expect(listStaging()).toEqual(
          [...songs, MANIFEST_FILE_NAME, SONGS_TO_BE_DELETED_FILE_NAME].sort(),
        );
      },
    );

    it.each([
      {
        choice: 'the latest of several earlier folders',
        closest: '2024-04-09-17:18:00',
        others: ['2024-04-09-17:17:59', '2023-04-09-17:18:05'],
      },
      {
        choice: 'an earlier folder over a newer but more distant one',
        closest: '2024-04-09-17:18:00',
        others: ['2024-04-10-00:00:00'],
      },
      {
        choice: 'a later folder over a more distant earlier one',
        closest: '2024-04-09-17:18:06',
        others: ['2024-04-09-17:18:00'],
      },
    ])('compares with $choice', async ({ closest, others }) => {
      others.forEach((name) => addDeployment(name, SONGS_A_AND_B));
      addDeployment(closest, [...SONGS_A_AND_B, toRow('ONLY_IN_CLOSEST')]);

      await deploy();

      expect(getUploadedJson(SONGS_TO_BE_DELETED_FILE_NAME)).toEqual([
        'Song ONLY_IN_CLOSEST.txt',
      ]);
    });
  });

  describe('Drive requests', () => {
    it('creates the folder and uploads each file with its type', async () => {
      addDeployment(PREVIOUS_DIR, [toRow('A')]);

      await deploy();

      const folderId = entries.find(({ name }) => name === DEPLOYMENT_DIR)?.id;
      const toUploadRequest = (name: string, mimeType: string) => ({
        requestBody: { name, mimeType, parents: [folderId] },
        media: { mimeType, body: expect.any(fs.ReadStream) },
      });
      expect(mockFiles.create.mock.calls).toEqual([
        [
          {
            requestBody: {
              name: DEPLOYMENT_DIR,
              mimeType: FOLDER_MIME_TYPE,
              parents: [ROOT_ID],
            },
            media: { mimeType: FOLDER_MIME_TYPE },
            fields: 'id',
          },
        ],
        [toUploadRequest(MANIFEST_FILE_NAME, JSON_MIME_TYPE)],
        [toUploadRequest(SONGS_TO_BE_DELETED_FILE_NAME, JSON_MIME_TYPE)],
        [toUploadRequest('Song B.pro', PRO_MIME_TYPE)],
      ]);
    });

    it('looks up the previous manifest and downloads its content', async () => {
      const folderId = addFolder(PREVIOUS_DIR);
      const manifestId = addManifest(folderId, SONGS_A_AND_B);

      await deploy();

      const listOptions = {
        fields: 'nextPageToken, files(id, name)',
        spaces: 'drive',
      };
      expect(mockFiles.list.mock.calls).toEqual([
        [
          {
            q: `'${ROOT_ID}' in parents and mimeType = '${FOLDER_MIME_TYPE}'`,
            ...listOptions,
          },
        ],
        [
          {
            q: `'${folderId}' in parents and name = '${MANIFEST_FILE_NAME}'`,
            ...listOptions,
          },
        ],
      ]);
      expect(mockFiles.get.mock.calls).toEqual([
        [{ fileId: manifestId, alt: 'media' }],
      ]);
    });

    it('connects to Drive v3 with the configured OAuth client', async () => {
      await deploy(await importNewRunner());

      expect(mockCreateAuthClient).toHaveBeenCalledWith(
        REMOTE_ENV.GDRIVE_BES_CLIENT_ID,
        REMOTE_ENV.GDRIVE_BES_CLIENT_SECRET,
      );
      expect(mockAuthClient.setCredentials).toHaveBeenCalledWith({
        refresh_token: REMOTE_ENV.GDRIVE_BES_CLIENT_REFRESH_TOKEN,
      });
      expect(mockCreateDrive).toHaveBeenCalledWith({
        version: 'v3',
        auth: mockAuthClient,
      });
    });

    it('connects at the first request and keeps that client between runs', async () => {
      const convert = await importNewRunner();
      writeSong('', '1', 'Song C.txt');
      await expect(deploy(convert)).rejects.toThrow(/missing an ID/);
      expect(mockCreateAuthClient).not.toHaveBeenCalled();
      fs.rmSync(path.join(sourceDir, 'Song C.txt'));

      await deploy(convert);
      process.env.GDRIVE_BES_CLIENT_ID = 'OTHER_CLIENT_ID';
      process.env.GDRIVE_ROOT_FOLDER_ID = 'OTHER_ROOT_ID';
      jest.setSystemTime(new Date(2024, 3, 9, 17, 19, 5));
      await deploy(convert);

      expect(mockCreateAuthClient.mock.calls).toEqual([
        [REMOTE_ENV.GDRIVE_BES_CLIENT_ID, REMOTE_ENV.GDRIVE_BES_CLIENT_SECRET],
      ]);
      expect(
        entries
          .filter(({ mimeType }) => mimeType === FOLDER_MIME_TYPE)
          .map(({ parent }) => parent),
      ).toEqual([ROOT_ID, 'OTHER_ROOT_ID']);
    });
  });

  it('publishes a song with a backslash in its file name', async () => {
    writeSong('C', '1', 'Song\\C.txt');
    addDeployment(PREVIOUS_DIR, SONGS_A_AND_B);

    await deploy();

    expect([...getUploads().keys()].sort()).toEqual([
      'Song\\C.pro',
      MANIFEST_FILE_NAME,
      SONGS_TO_BE_DELETED_FILE_NAME,
    ]);
    expect(listStaging()).toEqual([...getUploads().keys()].sort());
    expect(getUploadedJson(MANIFEST_FILE_NAME).inventory).toContainEqual(
      toRow('C', '1', 'Song\\C.txt'),
    );
  });

  it('ignores `.DS_Store` among the songs', async () => {
    fs.mkdirSync(path.join(sourceDir, 'nested'));
    [sourceDir, path.join(sourceDir, 'nested')].forEach((dir) =>
      fs.writeFileSync(path.join(dir, DS_STORE_FILE), 'ANY_FINDER_DATA'),
    );

    await deploy();

    expect([...getUploads().keys()].sort()).toEqual([
      'Song A.pro',
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('names the folder after the start of the run', async () => {
    mockFiles.list.mockImplementationOnce(async () => {
      jest.setSystemTime(new Date(2024, 3, 9, 18, 0, 0));
      return { data: { files: [] } };
    });

    await deploy();

    expect(entries[0].name).toBe(DEPLOYMENT_DIR);
    expect(readStagedManifest().updatedOn).toBe(DEPLOYMENT_DIR);
  });

  it('uploads songs five at a time once the lists are published', async () => {
    ['C', 'D', 'E', 'F', 'G'].forEach((id) => writeSong(id));
    addDeployment(PREVIOUS_DIR, []);
    const releases: (() => void)[] = [];
    beforeUploadCompletes = () =>
      new Promise((resolve) => releases.push(resolve));
    const lists = [
      DEPLOYMENT_DIR,
      MANIFEST_FILE_NAME,
      SONGS_TO_BE_DELETED_FILE_NAME,
    ];

    const deployment = deploy();

    for (const [index] of lists.entries()) {
      await waitFor(() => releases.length === index + 1);
      expect(startedUploads).toEqual(lists.slice(0, index + 1));
      releases[index]();
    }

    await waitFor(() => releases.length === lists.length + 5);
    expect(startedUploads).toHaveLength(lists.length + 5);
    releases[lists.length]();
    await waitFor(() => releases.length === lists.length + 6);
    expect(startedUploads).toHaveLength(lists.length + 6);

    beforeUploadCompletes = () => undefined;
    releases.forEach((release) => release());
    await deployment;
    expect(getUploads().size).toBe(2 + 7);
  });

  describe('failures', () => {
    it.each(Object.keys(REMOTE_ENV))(
      'stops before staging without `%s`',
      async (name) => {
        Reflect.deleteProperty(process.env, name);

        await expect(deploy()).rejects.toThrow(`No \`${name}\` env variable`);
        expect(fs.readdirSync(baseLocalDir)).toEqual([]);
        expect(mockFiles.list).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['has no ID', '', 'Song C.txt', /missing an ID/],
      ['has a duplicate ID', 'A', 'Song C.txt', /There are duplicates: A/],
      ['has a colliding name', 'C', 'song a.TXT', /Duplicate output \.pro/],
    ])(
      'stops before staging when a song %s',
      async (_case, id, name, message) => {
        fs.mkdirSync(path.join(sourceDir, 'nested'));
        writeSong(id, '1', path.join('nested', name));

        await expect(deploy()).rejects.toThrow(message);
        expect(fs.readdirSync(baseLocalDir)).toEqual([]);
        expect(mockFiles.list).not.toHaveBeenCalled();
      },
    );

    it('stops before contacting Drive when the staging folder exists', async () => {
      fs.mkdirSync(path.join(baseLocalDir, DEPLOYMENT_DIR));

      await expect(deploy()).rejects.toThrow(/does exists already/);
      expect(listStaging()).toEqual([]);
      expect(mockFiles.list).not.toHaveBeenCalled();
    });

    it.each([0, 2])(
      'publishes nothing when the previous folder holds %i manifests',
      async (count) => {
        const folderId = addFolder(PREVIOUS_DIR);
        Array.from({ length: count }, () => addManifest(folderId, []));

        await expect(deploy()).rejects.toThrow(/only one manifest file/);
        expect(startedUploads).toEqual([]);
        expect(listStaging()).toEqual([MANIFEST_FILE_NAME]);
      },
    );

    it.each(['list', 'get'] as const)(
      'publishes nothing when the Drive `%s` request fails',
      async (method) => {
        addDeployment(PREVIOUS_DIR, []);
        mockFiles[method].mockRejectedValueOnce(ANY_ERROR);

        await expect(deploy()).rejects.toBe(ANY_ERROR);
        expect(startedUploads).toEqual([]);
        expect(listStaging()).toEqual([MANIFEST_FILE_NAME]);
      },
    );

    it.each(['false', 'true'])(
      'publishes nothing when Drive holds a folder that is not a deployment and force is %s',
      async (force) => {
        process.env.FORCE_RELEASE_OF_ALL_SONGS = force;
        addFolder('Unrelated');

        await expect(deploy()).rejects.toThrow(TypeError);
        expect(startedUploads).toEqual([]);
      },
    );

    it('publishes nothing when the closest folder has no normalized name', async () => {
      addDeployment('2024-4-9-17:00:00', SONGS_A_AND_B);

      await expect(deploy()).rejects.toThrow(/only one manifest file/);
      expect(startedUploads).toEqual([]);
    });

    it.each([
      DEPLOYMENT_DIR,
      MANIFEST_FILE_NAME,
      SONGS_TO_BE_DELETED_FILE_NAME,
    ])('uploads nothing further when creating %s fails', async (failing) => {
      addDeployment(PREVIOUS_DIR, []);
      beforeUploadCompletes = (name) => {
        if (name === failing) {
          throw ANY_ERROR;
        }
      };

      await expect(deploy()).rejects.toBe(ANY_ERROR);
      expect(startedUploads[startedUploads.length - 1]).toBe(failing);
      expect(listStaging()).toEqual(
        [
          'Song A.pro',
          'Song B.pro',
          MANIFEST_FILE_NAME,
          SONGS_TO_BE_DELETED_FILE_NAME,
        ].sort(),
      );
    });

    it('starts no new song upload after one fails and keeps the partial folder', async () => {
      ['C', 'D', 'E', 'F', 'G'].forEach((id) => writeSong(id));
      const releases: (() => void)[] = [];
      let fail: (error: Error) => void = () => undefined;
      beforeUploadCompletes = (name) => {
        if (!name.endsWith('.pro')) {
          return;
        }
        return new Promise((resolve, reject) => {
          releases.push(resolve);
          fail = reject;
        });
      };

      const deployment = deploy();
      await waitFor(() => releases.length === 5);
      fail(ANY_ERROR);
      await expect(deployment).rejects.toBe(ANY_ERROR);
      releases.forEach((release) => release());
      await waitFor(() => getUploads().size === 1 + 4);

      // One folder, one manifest and the five songs that were under way
      expect(startedUploads).toHaveLength(2 + 5);
      expect(getUploads().has(MANIFEST_FILE_NAME)).toBe(true);
    });
  });
});
