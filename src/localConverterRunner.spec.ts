import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createSongFileContent,
  deploymentConfigFixture,
} from '../mocks/deployment.js';
import { convertSongsToPP7FormatLocally } from './localConverterRunner.js';

// Literal on purpose: other tools rely on these names, so a rename must fail.
const MANIFEST_FILE_NAME = 'manifest.json';
const DS_STORE_FILE = '.DS_Store';

const FIRST_DEPLOYMENT_DATE = new Date(2024, 3, 9, 17, 18, 5);
const SECOND_DEPLOYMENT_DATE = new Date(2024, 3, 9, 17, 19, 5);
const FIRST_DEPLOYMENT_DIR = '2024-04-09-17:18:05';
const SECOND_DEPLOYMENT_DIR = '2024-04-09-17:19:05';

describe('localConverterRunner', () => {
  let tempDir: string;
  let sourceDir: string;
  let baseLocalDir: string;
  let consoleLogSpy: jest.Spied<typeof console.log>;

  const writeSong = (fileName: string, id: string, contentHash: string) => {
    const filePath = path.join(sourceDir, fileName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, createSongFileContent(id, contentHash));
  };

  const deployAt = async (date: Date) => {
    jest.setSystemTime(date);

    await convertSongsToPP7FormatLocally({
      sourceDir,
      baseLocalDir,
      config: deploymentConfigFixture,
    });
  };

  const listDeploymentDir = (deploymentDir: string) =>
    fs.readdirSync(path.join(baseLocalDir, deploymentDir)).sort();

  const getLoggedMessages = () =>
    consoleLogSpy.mock.calls.map(([message]) => String(message));

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-migrator-'));
    sourceDir = path.join(tempDir, 'songs');
    baseLocalDir = path.join(tempDir, 'out');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(baseLocalDir);

    writeSong('Song A.txt', 'A', '1');
    writeSong('Song B.txt', 'B', '1');

    // File-system callbacks rely on the real `nextTick` and `setImmediate`.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(jest.fn());
  });

  afterEach(() => {
    jest.useRealTimers();
    consoleLogSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('converts every song on the first deployment', async () => {
    await deployAt(FIRST_DEPLOYMENT_DATE);

    expect(listDeploymentDir(FIRST_DEPLOYMENT_DIR)).toEqual([
      'Song A.pro',
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('converts only new or changed songs on the next deployment', async () => {
    await deployAt(FIRST_DEPLOYMENT_DATE);
    writeSong('Song B.txt', 'B', '2');
    writeSong('Song C.txt', 'C', '1');

    await deployAt(SECOND_DEPLOYMENT_DATE);

    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      'Song B.pro',
      'Song C.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('skips the conversion when nothing changed', async () => {
    await deployAt(FIRST_DEPLOYMENT_DATE);

    await deployAt(SECOND_DEPLOYMENT_DATE);

    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      MANIFEST_FILE_NAME,
    ]);
    expect(getLoggedMessages()).toContain(
      'Skip incremental local deployments as no changes have been found between the last two versions.',
    );
  });

  it('reports removed songs when a deployment only removes songs', async () => {
    await deployAt(FIRST_DEPLOYMENT_DATE);
    fs.rmSync(path.join(sourceDir, 'Song B.txt'));

    await deployAt(SECOND_DEPLOYMENT_DATE);

    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      MANIFEST_FILE_NAME,
    ]);
    expect(getLoggedMessages()).toContain(
      'The following songs have been removed: Song B.txt manually.',
    );
  });

  it('rejects duplicate basenames in different source folders before writing output files', async () => {
    writeSong('group_a/Shared Song.txt', 'SHARED_1', '1');
    writeSong('group_b/shared song.txt', 'SHARED_2', '2');

    await expect(deployAt(FIRST_DEPLOYMENT_DATE)).rejects.toThrow(
      /Duplicate output \.pro file names detected.*shared song\.pro/,
    );
    expect(fs.readdirSync(baseLocalDir)).toEqual([]);
  });

  it('rejects decomposed vs composed Unicode accent collisions across folders', async () => {
    writeSong('group_a/C\u00e2ntec.txt', 'NFC_ID', '1');
    writeSong('group_b/Ca\u0302ntec.txt', 'NFD_ID', '2');

    await expect(deployAt(FIRST_DEPLOYMENT_DATE)).rejects.toThrow(
      /Duplicate output \.pro file names detected/,
    );
    expect(fs.readdirSync(baseLocalDir)).toEqual([]);
  });

  it('preserves distinct group variants across a full build and a one-song incremental deploy', async () => {
    writeSong(
      'grupe_scoala_duminicala/Ce ma spala de pacat - Scoala duminicala.txt',
      'SD_ID',
      '1',
    );
    writeSong(
      'trupe_lauda_si_inchinare/Ce ma spala de pacat.txt',
      'WORSHIP_ID',
      '1',
    );

    await deployAt(FIRST_DEPLOYMENT_DATE);

    expect(listDeploymentDir(FIRST_DEPLOYMENT_DIR)).toEqual([
      'Ce ma spala de pacat - Scoala duminicala.pro',
      'Ce ma spala de pacat.pro',
      'Song A.pro',
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);

    writeSong(
      'grupe_scoala_duminicala/Ce ma spala de pacat - Scoala duminicala.txt',
      'SD_ID',
      '2',
    );

    await deployAt(SECOND_DEPLOYMENT_DATE);

    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      'Ce ma spala de pacat - Scoala duminicala.pro',
      MANIFEST_FILE_NAME,
    ]);

    const secondManifest = JSON.parse(
      fs
        .readFileSync(
          path.join(baseLocalDir, SECOND_DEPLOYMENT_DIR, MANIFEST_FILE_NAME),
        )
        .toString(),
    );
    expect(
      secondManifest.inventory
        .map((entry: { fileName: string }) => entry.fileName)
        .sort(),
    ).toEqual([
      'Ce ma spala de pacat - Scoala duminicala.txt',
      'Ce ma spala de pacat.txt',
      'Song A.txt',
      'Song B.txt',
    ]);
  });

  describe('staging manifest', () => {
    const readManifest = (deploymentDir: string) =>
      JSON.parse(
        fs.readFileSync(
          path.join(baseLocalDir, deploymentDir, MANIFEST_FILE_NAME),
          'utf8',
        ),
      );

    const toRow = (id: string, contentHash = '1', name = `Song ${id}`) => ({
      id,
      fileName: `${name}.txt`,
      contentHash,
    });

    it.each([
      {
        change: 'nothing changed',
        apply: () => undefined,
        inventory: [toRow('A'), toRow('B')],
      },
      {
        change: 'a song changed',
        apply: () => writeSong('Song B.txt', 'B', '2'),
        inventory: [toRow('A'), toRow('B', '2')],
      },
      {
        change: 'a song was added',
        apply: () => writeSong('Song C.txt', 'C', '1'),
        inventory: [toRow('A'), toRow('B'), toRow('C')],
      },
      {
        change: 'a song was renamed',
        apply: () =>
          fs.renameSync(
            path.join(sourceDir, 'Song B.txt'),
            path.join(sourceDir, 'Renamed B.txt'),
          ),
        inventory: [toRow('B', '1', 'Renamed B'), toRow('A')],
      },
      {
        change: 'a song was removed',
        apply: () => fs.rmSync(path.join(sourceDir, 'Song B.txt')),
        inventory: [toRow('A')],
      },
    ])('lists the full library when $change', async ({ apply, inventory }) => {
      await deployAt(FIRST_DEPLOYMENT_DATE);
      apply();

      await deployAt(SECOND_DEPLOYMENT_DATE);

      expect(readManifest(SECOND_DEPLOYMENT_DIR)).toEqual({
        updatedOn: SECOND_DEPLOYMENT_DIR,
        inventory,
      });
    });
  });

  it('converts a song with a backslash in its file name', async () => {
    writeSong('Song\\C.txt', 'C', '1');

    await deployAt(FIRST_DEPLOYMENT_DATE);

    expect(listDeploymentDir(FIRST_DEPLOYMENT_DIR)).toEqual([
      'Song A.pro',
      'Song B.pro',
      'Song\\C.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('ignores `.DS_Store` among the songs and the previous deployments', async () => {
    fs.mkdirSync(path.join(sourceDir, 'nested'));
    [sourceDir, path.join(sourceDir, 'nested'), baseLocalDir].forEach((dir) =>
      fs.writeFileSync(path.join(dir, DS_STORE_FILE), 'ANY_FINDER_DATA'),
    );

    await deployAt(FIRST_DEPLOYMENT_DATE);
    writeSong('Song B.txt', 'B', '2');
    await deployAt(SECOND_DEPLOYMENT_DATE);

    expect(listDeploymentDir(FIRST_DEPLOYMENT_DIR)).toEqual([
      'Song A.pro',
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);
    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('converts a renamed song and reports its old name', async () => {
    await deployAt(FIRST_DEPLOYMENT_DATE);
    fs.renameSync(
      path.join(sourceDir, 'Song B.txt'),
      path.join(sourceDir, 'Renamed B.txt'),
    );

    await deployAt(SECOND_DEPLOYMENT_DATE);

    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      'Renamed B.pro',
      MANIFEST_FILE_NAME,
    ]);
    expect(getLoggedMessages()).toContain(
      'The following songs have been removed: Song B.txt manually.',
    );
  });

  it('ignores the forced release that only applies to remote deployments', async () => {
    const originalForce = process.env.FORCE_RELEASE_OF_ALL_SONGS;
    process.env.FORCE_RELEASE_OF_ALL_SONGS = 'true';

    try {
      await deployAt(FIRST_DEPLOYMENT_DATE);
      await deployAt(SECOND_DEPLOYMENT_DATE);
    } finally {
      if (originalForce === undefined) {
        Reflect.deleteProperty(process.env, 'FORCE_RELEASE_OF_ALL_SONGS');
      } else {
        process.env.FORCE_RELEASE_OF_ALL_SONGS = originalForce;
      }
    }

    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      MANIFEST_FILE_NAME,
    ]);
  });

  it('compares with the closest deployment even when it is not the newest', async () => {
    const newestDate = new Date(2024, 3, 10);
    await deployAt(FIRST_DEPLOYMENT_DATE);
    writeSong('Song B.txt', 'B', '2');
    await deployAt(newestDate);

    await deployAt(SECOND_DEPLOYMENT_DATE);

    // The newest manifest already holds this change; the closest one does not.
    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('refuses to reuse the folder of a deployment in the same second', async () => {
    await deployAt(FIRST_DEPLOYMENT_DATE);
    writeSong('Song C.txt', 'C', '1');

    await expect(deployAt(FIRST_DEPLOYMENT_DATE)).rejects.toThrow(
      /does exists already/,
    );
    expect(listDeploymentDir(FIRST_DEPLOYMENT_DIR)).toEqual([
      'Song A.pro',
      'Song B.pro',
      MANIFEST_FILE_NAME,
    ]);
  });

  it('names the folder after the time before the songs are read', async () => {
    const readFileSync = fs.readFileSync;
    jest.spyOn(fs, 'readFileSync').mockImplementation(((
      ...args: Parameters<typeof readFileSync>
    ) => {
      jest.setSystemTime(SECOND_DEPLOYMENT_DATE);
      return readFileSync(...args);
    }) as typeof readFileSync);

    try {
      await deployAt(FIRST_DEPLOYMENT_DATE);
    } finally {
      jest.mocked(fs.readFileSync).mockRestore();
    }

    expect(fs.readdirSync(baseLocalDir)).toEqual([FIRST_DEPLOYMENT_DIR]);
  });

  it('looks for the previous manifest under the normalized folder name', async () => {
    fs.mkdirSync(path.join(baseLocalDir, '2024-4-9-17:18:05'));

    await expect(deployAt(SECOND_DEPLOYMENT_DATE)).rejects.toThrow(
      new RegExp(`ENOENT.*${FIRST_DEPLOYMENT_DIR}`),
    );
  });

  it.each([
    ['has no ID', '', /missing an ID/],
    ['shares the ID of another song', 'A', /There are duplicates: A/],
  ])('stages nothing when a song %s', async (_case, id, message) => {
    writeSong('Song C.txt', id, '1');

    await expect(deployAt(FIRST_DEPLOYMENT_DATE)).rejects.toThrow(message);
    expect(fs.readdirSync(baseLocalDir)).toEqual([]);
  });

  it('leaves only the staged manifest when the previous one is missing', async () => {
    fs.mkdirSync(path.join(baseLocalDir, FIRST_DEPLOYMENT_DIR));

    await expect(deployAt(SECOND_DEPLOYMENT_DATE)).rejects.toThrow(/ENOENT/);
    expect(listDeploymentDir(SECOND_DEPLOYMENT_DIR)).toEqual([
      MANIFEST_FILE_NAME,
    ]);
  });
});
