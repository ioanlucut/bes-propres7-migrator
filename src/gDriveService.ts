import fs from 'fs';
import { Readable } from 'stream';
import pMap from 'p-map';
import type { drive_v3 } from '@googleapis/drive';
import { type Log, logProcessingFile } from './core.js';
import { ConvertedFileStats, SongsInventoryManifest } from './types.js';
import assert from 'node:assert';
import lodash from 'lodash';
import {
  MANIFEST_FILE_NAME,
  SONGS_TO_BE_DELETED_FILE_NAME,
} from './constants.js';

const { first, size } = lodash;

const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const DEFAULT_PP7_MIME_FILE = 'application/octet-stream';
const JSON_MIME_TYPE = 'application/json';
const GDRIVE_FIELD_ID = 'id';

export type OpenFile = (filePath: string) => Readable;

/**
 * Reads the file before the upload starts, so a missing file rejects the
 * upload. The Drive client does not handle the errors of a file stream, which
 * would end the process instead.
 */
export const openFileInMemory: OpenFile = (filePath) =>
  Readable.from(fs.readFileSync(filePath));

export const uploadAssetsToGDrive = async (
  client: drive_v3.Drive,
  rootFolderId: string,
  convertedFilesStats: ConvertedFileStats[],
  versionedDir: string,
  localManifestFilePath: string,
  localObsoleteSongsFilePath?: string,
  log: Log = console.log,
  openFile: OpenFile = fs.createReadStream,
) => {
  // ---
  // New GDrive folder
  const newGDriveFolder = await client.files.create({
    requestBody: {
      name: versionedDir,
      mimeType: FOLDER_MIME_TYPE,
      parents: [rootFolderId],
    },
    media: {
      mimeType: FOLDER_MIME_TYPE,
    },
    fields: GDRIVE_FIELD_ID,
  });

  // ---
  // Upload manifest
  await client.files.create({
    requestBody: {
      name: MANIFEST_FILE_NAME,
      mimeType: JSON_MIME_TYPE,
      parents: [newGDriveFolder.data.id as string],
    },
    media: {
      mimeType: JSON_MIME_TYPE,
      body: openFile(localManifestFilePath),
    },
  });

  if (localObsoleteSongsFilePath) {
    // ---
    // Upload obsolete songs list

    await client.files.create({
      requestBody: {
        name: SONGS_TO_BE_DELETED_FILE_NAME,
        mimeType: JSON_MIME_TYPE,
        parents: [newGDriveFolder.data.id as string],
      },
      media: {
        mimeType: JSON_MIME_TYPE,
        body: openFile(localObsoleteSongsFilePath),
      },
    });
  }

  (
    await pMap(
      convertedFilesStats,
      async ({ songFileName, songFilePath }) =>
        client.files.create({
          requestBody: {
            name: songFileName,
            mimeType: DEFAULT_PP7_MIME_FILE,
            parents: [newGDriveFolder.data.id as string],
          },
          media: {
            mimeType: DEFAULT_PP7_MIME_FILE,
            body: openFile(songFilePath),
          },
        }),
      { concurrency: 5, stopOnError: true },
    )
  ).forEach(({ data }) => {
    logProcessingFile(
      data.name as string,
      'Uploaded successfully to GDrive.',
      log,
    );
  });
};

export const getExistingFoldersFromRoot = async (
  client: drive_v3.Drive,
  rootFolderId: string,
) => {
  const newGDriveFolder = await client.files.list({
    q: `'${rootFolderId}' in parents and mimeType = '${FOLDER_MIME_TYPE}'`,
    fields: 'nextPageToken, files(id, name)',
    spaces: 'drive',
  });

  return newGDriveFolder.data.files?.map(({ id, name: folderName }) => ({
    id,
    folderName,
  })) as {
    id: string;
    folderName: string;
  }[];
};

export const getPreviousManifestFileBy = async (
  client: drive_v3.Drive,
  previousDeploymentDirFileId: string,
) => {
  const previousGDriveManifestFileInDeploymentFolder = await client.files.list({
    q: `'${previousDeploymentDirFileId}' in parents and name = '${MANIFEST_FILE_NAME}'`,
    fields: 'nextPageToken, files(id, name)',
    spaces: 'drive',
  });

  assert.ok(
    size(previousGDriveManifestFileInDeploymentFolder.data.files) === 1,
    'There should be only one manifest file in the deployment folder.',
  );

  const manifestFileId = first(
    previousGDriveManifestFileInDeploymentFolder.data.files,
  )?.id as string;

  const { data } = await client.files.get({
    fileId: manifestFileId,
    alt: 'media',
  });

  return data as SongsInventoryManifest;
};
