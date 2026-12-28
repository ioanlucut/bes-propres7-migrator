import assert from 'node:assert';
import type { drive_v3 } from '@googleapis/drive';
import type { Config } from './proPresenter7SongConverter.js';
import { getDeployableSongs } from './converterService.js';
import './loadEnv.js';
import { createGDriveClient } from './gDriveClient.js';
import { releaseSongsToGDrive } from './releaseSongs.js';

let gDriveClient: drive_v3.Drive | undefined;

const getGDriveClientFromEnv = () => {
  gDriveClient ??= createGDriveClient({
    clientId: process.env.GDRIVE_BES_CLIENT_ID,
    clientSecret: process.env.GDRIVE_BES_CLIENT_SECRET,
    refreshToken: process.env.GDRIVE_BES_CLIENT_REFRESH_TOKEN,
  });

  return gDriveClient;
};

export const convertSongsToPP7FormatRemotely = async ({
  sourceDir,
  baseLocalDir,
  config,
}: {
  sourceDir: string;
  baseLocalDir: string;
  config: Config;
}) => {
  assert.ok(
    process.env.GDRIVE_ROOT_FOLDER_ID,
    'No `GDRIVE_ROOT_FOLDER_ID` env variable set.',
  );
  assert.ok(
    process.env.GDRIVE_BES_CLIENT_ID,
    'No `GDRIVE_BES_CLIENT_ID` env variable set.',
  );
  assert.ok(
    process.env.GDRIVE_BES_CLIENT_SECRET,
    'No `GDRIVE_BES_CLIENT_SECRET` env variable set.',
  );
  assert.ok(
    process.env.GDRIVE_BES_CLIENT_REFRESH_TOKEN,
    'No `GDRIVE_BES_CLIENT_REFRESH_TOKEN` env variable set.',
  );
  assert.ok(
    process.env.CONNECT_TO_G_DRIVE,
    'No `CONNECT_TO_G_DRIVE` env variable set.',
  );

  const startedAt = new Date();

  await releaseSongsToGDrive({
    songs: await getDeployableSongs(sourceDir),
    config,
    baseLocalDir,
    startedAt,
    gDrive: {
      getClient: getGDriveClientFromEnv,
      rootFolderId: process.env.GDRIVE_ROOT_FOLDER_ID,
    },
    force: process.env.FORCE_RELEASE_OF_ALL_SONGS === 'true',
  });
};
