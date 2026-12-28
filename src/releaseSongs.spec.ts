import { jest } from '@jest/globals';
import type { drive_v3 } from '@googleapis/drive';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createSongFileContent,
  deploymentConfigFixture,
} from '../mocks/deployment.js';
import { Presentation } from '../proto/presentation.js';
import { parseSong } from './songsParser.js';
import type { ReleasableSong } from './types.js';

type CreateRequest = {
  requestBody: { name: string; parents: string[] };
  media: { body?: fs.ReadStream };
};

const mockReadSourceDir = jest.fn();
const mockCreateDrive = jest.fn();

jest.unstable_mockModule('recursive-readdir', () => ({
  default: mockReadSourceDir,
}));
jest.unstable_mockModule('@googleapis/drive', () => ({
  auth: { OAuth2: mockCreateDrive },
  drive: mockCreateDrive,
}));

const { releaseSongsLocally, releaseSongsToGDrive } =
  await import('./releaseSongs.js');

const STARTED_AT = new Date(2024, 3, 9, 17, 18, 5);
const DEPLOYMENT_DIR = '2024-04-09-17:18:05';
const PREVIOUS_DIR = '2024-04-09-17:00:00';
const ROOT_ID = 'EXPLICIT_ROOT_ID';

const createSong = (
  id: string,
  fileName = `Song ${id}.txt`,
): ReleasableSong => ({
  song: parseSong(createSongFileContent(id, '1')),
  fileName,
});

const toRow = (id: string) => ({
  id,
  fileName: `Song ${id}.txt`,
  contentHash: '1',
});

const SONGS = [createSong('B'), createSong('A')];
const PREVIOUS_MANIFEST = {
  updatedOn: PREVIOUS_DIR,
  inventory: [toRow('A'), toRow('REMOVED')],
};

describe('releaseSongs', () => {
  const originalEnv = process.env;
  let baseLocalDir: string;

  const listStaging = () =>
    fs.readdirSync(path.join(baseLocalDir, DEPLOYMENT_DIR)).sort();

  const readStaged = (name: string) =>
    fs.readFileSync(path.join(baseLocalDir, DEPLOYMENT_DIR, name));

  const createGDrive = (previousManifest?: unknown) => {
    const uploads: { name: string; parent: string }[] = [];
    const queries: string[] = [];
    const client = {
      files: {
        create: async ({ requestBody, media }: CreateRequest) => {
          const { name, parents } = requestBody;
          await media.body?.toArray();
          uploads.push({ name, parent: parents[0] });
          return { data: { id: 'NEW_FOLDER_ID', name } };
        },
        list: async ({ q }: { q: string }) => {
          queries.push(q);
          return {
            data: {
              files: previousManifest
                ? [{ id: 'ANY', name: PREVIOUS_DIR }]
                : [],
            },
          };
        },
        get: async () => ({ data: previousManifest }),
      },
    } as unknown as drive_v3.Drive;

    return {
      uploads,
      queries,
      gDrive: { getClient: () => client, rootFolderId: ROOT_ID },
    };
  };

  beforeEach(() => {
    baseLocalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-release-'));
    process.env = {
      ...originalEnv,
      LOCAL_SOURCE_DIR: '/AMBIENT_SOURCE',
      LOCAL_OUT_DIR: '/AMBIENT_OUT',
      GDRIVE_ROOT_FOLDER_ID: 'AMBIENT_ROOT_ID',
      GDRIVE_BES_CLIENT_ID: 'AMBIENT_CLIENT_ID',
      GDRIVE_BES_CLIENT_SECRET: 'AMBIENT_CLIENT_SECRET',
      GDRIVE_BES_CLIENT_REFRESH_TOKEN: 'AMBIENT_REFRESH_TOKEN',
      CONNECT_TO_G_DRIVE: 'false',
      FORCE_RELEASE_OF_ALL_SONGS: 'true',
    };
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
    fs.rmSync(baseLocalDir, { recursive: true, force: true });

    expect(mockReadSourceDir).not.toHaveBeenCalled();
    expect(mockCreateDrive).not.toHaveBeenCalled();
  });

  describe('locally', () => {
    const release = () =>
      releaseSongsLocally({
        songs: SONGS,
        config: deploymentConfigFixture,
        baseLocalDir,
        startedAt: STARTED_AT,
      });

    it('stages loaded songs without reading any file', async () => {
      const readFileSpy = jest.spyOn(fs, 'readFileSync');

      await release();

      expect(readFileSpy).not.toHaveBeenCalled();
      expect(listStaging()).toEqual([
        'Song A.pro',
        'Song B.pro',
        'manifest.json',
      ]);
      expect(JSON.parse(String(readStaged('manifest.json')))).toEqual({
        updatedOn: DEPLOYMENT_DIR,
        inventory: [toRow('A'), toRow('B')],
      });
      expect(Presentation.decode(readStaged('Song A.pro'))).toMatchObject({
        name: 'Song A',
        category: 'ANY_CATEGORY',
      });
    });

    it('reads only the previous manifest for an incremental release', async () => {
      const manifestPath = path.join(
        baseLocalDir,
        PREVIOUS_DIR,
        'manifest.json',
      );
      fs.mkdirSync(path.dirname(manifestPath));
      fs.writeFileSync(manifestPath, JSON.stringify(PREVIOUS_MANIFEST));
      const readFileSpy = jest.spyOn(fs, 'readFileSync');

      await release();

      expect(readFileSpy.mock.calls).toEqual([[manifestPath]]);
      expect(listStaging()).toEqual(['Song B.pro', 'manifest.json']);
    });
  });

  describe('to Google Drive', () => {
    const release = (
      gDrive: ReturnType<typeof createGDrive>['gDrive'],
      force: boolean,
    ) =>
      releaseSongsToGDrive({
        songs: SONGS,
        config: deploymentConfigFixture,
        baseLocalDir,
        startedAt: STARTED_AT,
        gDrive,
        force,
      });

    it('publishes only changes to the given root although the environment forces all', async () => {
      const { gDrive, uploads, queries } = createGDrive(PREVIOUS_MANIFEST);

      await release(gDrive, false);

      expect(queries[0]).toContain(`'${ROOT_ID}' in parents`);
      expect(uploads).toEqual([
        { name: DEPLOYMENT_DIR, parent: ROOT_ID },
        { name: 'manifest.json', parent: 'NEW_FOLDER_ID' },
        { name: 'songsToBeDeleted.json', parent: 'NEW_FOLDER_ID' },
        { name: 'Song B.pro', parent: 'NEW_FOLDER_ID' },
      ]);
      expect(JSON.parse(String(readStaged('songsToBeDeleted.json')))).toEqual([
        'Song REMOVED.txt',
      ]);
    });

    it('publishes every song when forced although the environment does not', async () => {
      process.env.FORCE_RELEASE_OF_ALL_SONGS = 'false';
      const { gDrive, uploads } = createGDrive(PREVIOUS_MANIFEST);

      await release(gDrive, true);

      expect(uploads.map(({ name }) => name).sort()).toEqual([
        DEPLOYMENT_DIR,
        'Song A.pro',
        'Song B.pro',
        'manifest.json',
      ]);
    });
  });

  it.each([
    ['has no ID', createSong(''), /missing an ID/],
    ['has a duplicate ID', createSong('A', 'Other.txt'), /duplicates: A/],
    ['has a colliding name', createSong('C', 'song a.TXT'), /Duplicate output/],
  ])('refuses to stage when a song %s', async (_case, song, message) => {
    const input = {
      songs: [...SONGS, song],
      config: deploymentConfigFixture,
      baseLocalDir,
      startedAt: STARTED_AT,
    };
    const { gDrive, queries } = createGDrive();

    await expect(releaseSongsLocally(input)).rejects.toThrow(message);
    await expect(
      releaseSongsToGDrive({ ...input, gDrive, force: false }),
    ).rejects.toThrow(message);
    expect(fs.readdirSync(baseLocalDir)).toEqual([]);
    expect(queries).toEqual([]);
  });
});
