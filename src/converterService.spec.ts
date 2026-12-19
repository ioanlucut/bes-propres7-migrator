import {
  assertNoOutputFileNameCollisions,
  getPreviousDeploymentDirectory,
  getSongDiffFromManifest,
  normalizeOutputFileNameKey,
  toProPresenterFileName,
  transformManifestToHashMapForFasterRetrievals,
} from './converterService';
import { parseDateFromVersionedDir } from './core';
import { DeployableSong, Song } from './types';

jest
  .useFakeTimers()
  .setSystemTime(new Date('2023-02-19T11:12:13.000Z').getTime());

const ANY_SINGLE_FILE_MANIFEST = {
  updatedOn: '',
  inventory: [
    {
      id: 'nYiNGfX9UX8pjzMcJPHqQG',
      fileName: 'Ekklesia - Un cantec de lauda.txt',
      contentHash: '0f2f14',
    },
  ],
};

const anyDeployableSong = (
  id: string,
  fileName: string,
  sourcePath?: string,
): DeployableSong => ({
  song: { id } as Song,
  fileName,
  fileAsText: '',
  sourcePath,
});

const getCollisionError = (songs: DeployableSong[]) => {
  try {
    assertNoOutputFileNameCollisions(songs);
  } catch (error) {
    return (error as Error).message;
  }

  return undefined;
};

describe('converterService', () => {
  describe('toProPresenterFileName', () => {
    it.each([
      ['Song.txt', 'Song.pro'],
      ['Song.TXT', 'Song.pro'],
      ['Song.txt.txt', 'Song.txt.pro'],
    ])('maps "%s" to "%s"', (fileName, expected) => {
      expect(toProPresenterFileName(fileName)).toBe(expected);
    });
  });

  describe('normalizeOutputFileNameKey', () => {
    it('folds case and Unicode composition but keeps "ß"', () => {
      expect(normalizeOutputFileNameKey('Ca\u0302ntare.TXT')).toBe(
        'c\u00e2ntare.pro',
      );
      expect(normalizeOutputFileNameKey('Maße.txt')).toBe('maße.pro');
      expect(normalizeOutputFileNameKey('Song.RTF')).toBe('song.rtf');
    });
  });

  describe('assertNoOutputFileNameCollisions', () => {
    it('accepts distinct output file names', () => {
      expect(
        getCollisionError([
          anyDeployableSong('1', 'Maße.txt'),
          anyDeployableSong('2', 'Masse.txt'),
          anyDeployableSong('3', 'Other.txt'),
        ]),
      ).toBeUndefined();
    });

    it('rejects the same file name in different folders, naming both songs', () => {
      const message = getCollisionError([
        anyDeployableSong('1', 'Song.txt', 'dirA/Song.txt'),
        anyDeployableSong('2', 'Song.txt', 'dirB/Song.txt'),
      ]);

      expect(message).toContain('song.pro');
      expect(message).toContain('id: 1');
      expect(message).toContain('id: 2');
      expect(message).toContain('dirA/Song.txt');
      expect(message).toContain('dirB/Song.txt');
    });

    it.each([
      ['case only', 'Song.txt', 'song.txt'],
      ['NFC vs NFD', 'Ca\u0302ntare.txt', 'C\u00e2ntare.txt'],
      ['extension case', 'Song.txt', 'Song.TXT'],
      ['Greek final sigma', 'ΟΣ.txt', 'ος.txt'],
      ['pass-through output', 'Song.txt', 'Song.pro'],
    ])('rejects a %s collision', (_, first, second) => {
      expect(
        getCollisionError([
          anyDeployableSong('1', first),
          anyDeployableSong('2', second),
        ]),
      ).toBeDefined();
    });

    it('lists every colliding group', () => {
      const message = getCollisionError([
        anyDeployableSong('1', 'A.txt'),
        anyDeployableSong('2', 'a.txt'),
        anyDeployableSong('3', 'B.txt'),
        anyDeployableSong('4', 'b.TXT'),
        anyDeployableSong('5', 'C.txt'),
      ]);

      expect(message).toContain('"a.pro"');
      expect(message).toContain('"b.pro"');
      expect(message).not.toContain('"c.pro"');
    });
  });

  describe('getPreviousDeploymentDirectory', () => {
    it('should work correctly', () => {
      expect(
        getPreviousDeploymentDirectory(
          parseDateFromVersionedDir('2023-26-20-11:12:13'),
          [
            {
              deploymentDirDate: parseDateFromVersionedDir(
                '2023-02-20-11:12:13',
              ),

              deploymentDir: '2023-02-20-11:12:13',
            },
            {
              deploymentDirDate: parseDateFromVersionedDir(
                '2023-02-24-11:12:13',
              ),

              deploymentDir: '2023-02-24-11:12:13',
            },
            {
              deploymentDirDate: parseDateFromVersionedDir(
                '2023-02-25-11:12:13',
              ),

              deploymentDir: '2023-02-25-11:12:13',
            },
            {
              deploymentDirDate: parseDateFromVersionedDir(
                '2023-02-25-11:13:13',
              ),

              deploymentDir: '2023-02-25-11:13:13',
            },
          ],
        ),
      ).toMatchInlineSnapshot(`"2023-02-25-11:13:13"`);
    });
  });

  describe('transformManifestToHashMapForFasterRetrievals', () => {
    it('should work correctly', () => {
      expect(
        transformManifestToHashMapForFasterRetrievals([
          {
            id: 'nYiNGfX9UX8pjzMcJPHqQG',
            fileName: 'Ekklesia - Un cantec de lauda.txt',
            contentHash: '0f2f14',
          },
        ]),
      ).toMatchInlineSnapshot(`
        {
          "nYiNGfX9UX8pjzMcJPHqQG": {
            "contentHash": "0f2f14",
            "fileName": "Ekklesia - Un cantec de lauda.txt",
            "id": "nYiNGfX9UX8pjzMcJPHqQG",
          },
        }
      `);
    });
  });

  describe('getSongDiffFromManifest', () => {
    it('should return empty arrays for the same manifest content', () => {
      expect(
        getSongDiffFromManifest(
          ANY_SINGLE_FILE_MANIFEST,
          ANY_SINGLE_FILE_MANIFEST,
        ),
      ).toMatchInlineSnapshot(`
        {
          "newOrUpdatedSongs": [],
          "toBeRemovedFileNames": [],
        }
      `);
    });

    it('should spot correctly an updated song based on the `contentHash`', () => {
      expect(
        getSongDiffFromManifest(
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_FILE_NAME.txt',
                contentHash: 'ANY_UPDATED_C_HASH',
              },
            ],
          },
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_FILE_NAME.txt',
                contentHash: 'ANY_C_HASH',
              },
            ],
          },
        ),
      ).toMatchInlineSnapshot(`
        {
          "newOrUpdatedSongs": [
            {
              "contentHash": "ANY_UPDATED_C_HASH",
              "fileName": "ANY_FILE_NAME.txt",
              "id": "1",
            },
          ],
          "toBeRemovedFileNames": [],
        }
      `);
    });

    it('should spot correctly an updated song based on the `contentHash` even if the file name has changed (and mark as deleted)', () => {
      expect(
        getSongDiffFromManifest(
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_UPDATED_FILE_NAME.txt',
                contentHash: 'ANY_UPDATED_C_HASH',
              },
            ],
          },
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_FILE_NAME.txt',
                contentHash: 'ANY_C_HASH',
              },
            ],
          },
        ),
      ).toMatchInlineSnapshot(`
        {
          "newOrUpdatedSongs": [
            {
              "contentHash": "ANY_UPDATED_C_HASH",
              "fileName": "ANY_UPDATED_FILE_NAME.txt",
              "id": "1",
            },
          ],
          "toBeRemovedFileNames": [
            "ANY_FILE_NAME.txt",
          ],
        }
      `);
    });

    it('should spot correctly a new song based on the `id` not known in the previous manifest', () => {
      expect(
        getSongDiffFromManifest(
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_FILE_NAME_1.txt',
                contentHash: 'ANY_C_HASH',
              },
              {
                id: '2',
                fileName: 'ANY_NEW_FILE_NAME.txt',
                contentHash: 'ANY_NEW_HASH',
              },
            ],
          },
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_FILE_NAME_1.txt',
                contentHash: 'ANY_C_HASH',
              },
            ],
          },
        ),
      ).toMatchInlineSnapshot(`
        {
          "newOrUpdatedSongs": [
            {
              "contentHash": "ANY_NEW_HASH",
              "fileName": "ANY_NEW_FILE_NAME.txt",
              "id": "2",
            },
          ],
          "toBeRemovedFileNames": [],
        }
      `);
    });

    it('should mark songs as to be deleted correctly', () => {
      expect(
        getSongDiffFromManifest(
          {
            updatedOn: '',
            inventory: [],
          },
          {
            updatedOn: '',
            inventory: [
              {
                id: '1',
                fileName: 'ANY_FILE_NAME_1.txt',
                contentHash: 'ANY_C_HASH',
              },
              {
                id: '2',
                fileName: 'ANY_NEW_FILE_NAME.txt',
                contentHash: 'ANY_NEW_HASH',
              },
            ],
          },
        ),
      ).toMatchInlineSnapshot(`
        {
          "newOrUpdatedSongs": [],
          "toBeRemovedFileNames": [
            "ANY_FILE_NAME_1.txt",
            "ANY_NEW_FILE_NAME.txt",
          ],
        }
      `);
    });

    it('should work correctly for file renames only (no changes)', () => {
      expect(
        getSongDiffFromManifest(
          {
            inventory: [
              {
                id: 'de8UGb2cKEsThEuMwFvjQq',
                fileName: 'A Mea iubire si mantuire.txt',
                contentHash: 'a83f0e',
              },
            ],

            updatedOn: '2023-09-25-17:14:16',
          },
          {
            inventory: [
              {
                id: 'de8UGb2cKEsThEuMwFvjQq',
                fileName: 'A mea iubire si mantuire.txt',
                contentHash: 'a83f0e',
              },
            ],

            updatedOn: '2023-09-25-17:14:16',
          },
        ),
      ).toMatchInlineSnapshot(`
        {
          "newOrUpdatedSongs": [
            {
              "contentHash": "a83f0e",
              "fileName": "A Mea iubire si mantuire.txt",
              "id": "de8UGb2cKEsThEuMwFvjQq",
            },
          ],
          "toBeRemovedFileNames": [
            "A mea iubire si mantuire.txt",
          ],
        }
      `);
    });

    it('keeps the output when only the extension case changes', () => {
      const song = { id: '1', fileName: 'Song.txt', contentHash: 'h1' };
      const { toBeRemovedFileNames } = getSongDiffFromManifest(
        { updatedOn: '', inventory: [{ ...song, fileName: 'Song.TXT' }] },
        { updatedOn: '', inventory: [song] },
      );

      expect(toBeRemovedFileNames).toEqual([]);
    });

    it('lists the old name once when both colliding songs move', () => {
      const first = { id: '1', fileName: 'Song.txt', contentHash: 'h1' };
      const second = { id: '2', fileName: 'Song.txt', contentHash: 'h2' };
      const { toBeRemovedFileNames } = getSongDiffFromManifest(
        {
          updatedOn: '',
          inventory: [
            { ...first, fileName: 'First.txt' },
            { ...second, fileName: 'Second.txt' },
          ],
        },
        { updatedOn: '', inventory: [first, second] },
      );

      expect(toBeRemovedFileNames).toEqual(['Song.txt']);
    });

    it('regenerates every surviving song of a previously colliding output file name', () => {
      const { newOrUpdatedSongs, toBeRemovedFileNames } =
        getSongDiffFromManifest(
          {
            updatedOn: '',
            inventory: [
              { id: '1', fileName: 'Ingenunchiat.txt', contentHash: 'h1' },
              { id: '2', fileName: 'Ingenunchiat (2).txt', contentHash: 'h2' },
              { id: '3', fileName: 'Other.txt', contentHash: 'h3' },
            ],
          },
          {
            updatedOn: '',
            inventory: [
              { id: '1', fileName: 'Ingenunchiat.txt', contentHash: 'h1' },
              { id: '2', fileName: 'Ingenunchiat.txt', contentHash: 'h2' },
              { id: '3', fileName: 'Other.txt', contentHash: 'h3' },
            ],
          },
        );

      expect(newOrUpdatedSongs.map(({ id }) => id).sort()).toEqual(['1', '2']);
      // "Ingenunchiat.pro" is still written by song 1, so it must not be deleted
      expect(toBeRemovedFileNames).toEqual([]);
    });
  });
});
