import fs from 'fs';
import fsExtra from 'fs-extra';
import path from 'path';
import assert from 'node:assert';
import lodash from 'lodash';
import chalk from 'chalk';
import type { drive_v3 } from '@googleapis/drive';
import type { Config } from './proPresenter7SongConverter.js';
import {
  DS_STORE_FILE,
  MANIFEST_FILE_NAME,
  SONGS_TO_BE_DELETED_FILE_NAME,
} from './constants.js';
import {
  getVersionedDir,
  type Log,
  logFileWithLinkInConsole,
  logProcessingFile,
  parseDateFromVersionedDir,
} from './core.js';
import {
  assertUniqueOutputFileNames,
  getConvertedAndWrittenToLocalOutDirSongs,
  getPreviousDeploymentDirectory,
  getSongDiffFromManifest,
} from './converterService.js';
import {
  getExistingFoldersFromRoot,
  getPreviousManifestFileBy,
  type OpenFile,
  uploadAssetsToGDrive,
} from './gDriveService.js';
import { generateManifest } from './manifestGenerator.js';
import type { ReleasableSong, SongsInventoryManifest } from './types.js';

const { isEmpty } = lodash;

export type ReleaseInput = {
  /** The full library, because a song that is missing here counts as removed. */
  songs: ReleasableSong[];
  config: Config;
  baseLocalDir: string;
  /** Names the release folder and decides which previous one is the closest. */
  startedAt: Date;
  /** Receives every message, including song names, IDs and hashes. */
  log?: Log;
};

export type GDriveTarget = {
  /** Called once per release, right before its first Drive request. */
  getClient: () => drive_v3.Drive;
  rootFolderId: string;
  /** Opens a staged file for its upload, by default as a file stream. */
  openFile?: OpenFile;
};

const isPlainFileName = (fileName: string) =>
  !['', '.', '..'].includes(fileName) && path.basename(fileName) === fileName;

const createManifest = async (
  songs: ReleasableSong[],
  updatedOn: string,
): Promise<SongsInventoryManifest> => {
  const songsWithoutId = songs.filter(({ song }) => !song.id);

  if (!isEmpty(songsWithoutId)) {
    throw new Error(
      `The following songs are missing an ID: ${JSON.stringify(
        songsWithoutId.map(({ fileName }) => fileName),
      )}`,
    );
  }

  const songsWithPath = songs.filter(
    ({ fileName }) => !isPlainFileName(fileName),
  );

  if (!isEmpty(songsWithPath)) {
    throw new Error(
      `The following songs must have plain file names without a path: ${JSON.stringify(
        songsWithPath.map(({ fileName }) => fileName),
      )}`,
    );
  }

  assertUniqueOutputFileNames(songs);

  return { inventory: await generateManifest(songs), updatedOn };
};

// Synchronous, so a local release can list the previous deployments before
// another one in this process stages its own folder.
const stageManifest = (
  manifest: SongsInventoryManifest,
  baseLocalDir: string,
) => {
  const versionedDir = manifest.updatedOn;
  const stagingDir = `${baseLocalDir}/${versionedDir}`;
  const manifestFilePath = path.join(stagingDir, MANIFEST_FILE_NAME);

  assert(
    !fsExtra.pathExistsSync(stagingDir),
    `The out directory "${stagingDir}" does exists already.`,
  );

  fsExtra.ensureDirSync(stagingDir);
  fs.writeFileSync(manifestFilePath, JSON.stringify(manifest));

  return {
    versionedDir,
    deploymentDate: parseDateFromVersionedDir(versionedDir),
    stagingDir,
    manifestFilePath,
  };
};

const withDeploymentDate = <T extends { deploymentDir: string }>(
  deployment: T,
) => ({
  ...deployment,
  deploymentDirDate: parseDateFromVersionedDir(deployment.deploymentDir),
});

const planIncrementalRelease = (
  songs: ReleasableSong[],
  manifest: SongsInventoryManifest,
  previousManifest: SongsInventoryManifest,
) => {
  const diff = getSongDiffFromManifest(manifest, previousManifest);
  const changedIds = new Set(diff.newOrUpdatedSongs.map(({ id }) => id));

  return {
    ...diff,
    hasChanges:
      !isEmpty(diff.newOrUpdatedSongs) || !isEmpty(diff.toBeRemovedFileNames),
    changedSongs: songs.filter(({ song }) => changedIds.has(song.id)),
  };
};

const readLocalManifest = (manifestFilePath: string, log: Log) => {
  log(`Previous deployment manifest file path: ${manifestFilePath}.`);

  const manifest = JSON.parse(
    fs.readFileSync(manifestFilePath).toString(),
  ) as SongsInventoryManifest;

  logProcessingFile(manifestFilePath, 'Previous manifest inspection', log);
  logFileWithLinkInConsole(manifestFilePath, log);

  return manifest;
};

/** Releases loaded songs into a new folder of `baseLocalDir`. */
export const releaseSongsLocally = async ({
  songs,
  config,
  baseLocalDir,
  startedAt,
  log = console.log,
}: ReleaseInput) => {
  const manifest = await createManifest(songs, getVersionedDir(startedAt));
  const { versionedDir, deploymentDate, stagingDir } = stageManifest(
    manifest,
    baseLocalDir,
  );

  const previousDeployments = fsExtra
    .readdirSync(baseLocalDir)
    .filter((name) => name !== DS_STORE_FILE && name !== versionedDir)
    .map((deploymentDir) => withDeploymentDate({ deploymentDir }));

  if (isEmpty(previousDeployments)) {
    log(
      `No previous deployment found in "${baseLocalDir}". Skip incremental deployments by doing a full deployment. Please proceed with a full manual import in PP7.`,
    );
    getConvertedAndWrittenToLocalOutDirSongs(songs, stagingDir, config, log);

    return;
  }

  const { hasChanges, changedSongs, toBeRemovedFileNames } =
    planIncrementalRelease(
      songs,
      manifest,
      readLocalManifest(
        path.join(
          baseLocalDir,
          getPreviousDeploymentDirectory(deploymentDate, previousDeployments),
          MANIFEST_FILE_NAME,
        ),
        log,
      ),
    );

  if (!hasChanges) {
    log(
      `Skip incremental local deployments as no changes have been found between the last two versions.`,
    );

    return;
  }

  getConvertedAndWrittenToLocalOutDirSongs(
    changedSongs,
    stagingDir,
    config,
    log,
  );

  if (!isEmpty(toBeRemovedFileNames)) {
    log(
      `The following songs have been removed: ${toBeRemovedFileNames} manually.`,
    );
  }
};

/** Stages loaded songs in `baseLocalDir`, then publishes them to Google Drive. */
export const releaseSongsToGDrive = async ({
  songs,
  config,
  baseLocalDir,
  startedAt,
  gDrive,
  force,
  log = console.log,
}: ReleaseInput & { gDrive: GDriveTarget; force: boolean }) => {
  const { rootFolderId, openFile } = gDrive;
  const manifest = await createManifest(songs, getVersionedDir(startedAt));
  const { versionedDir, deploymentDate, stagingDir, manifestFilePath } =
    stageManifest(manifest, baseLocalDir);
  const client = gDrive.getClient();

  const previousDeployments = (
    await getExistingFoldersFromRoot(client, rootFolderId)
  ).map(({ id, folderName: deploymentDir }) =>
    withDeploymentDate({ id, deploymentDir }),
  );
  const isAFirstDeployment = isEmpty(previousDeployments);

  if (isAFirstDeployment || force) {
    log(
      isAFirstDeployment
        ? `[Remote]: No previous deployment found in. Skip incremental deployments by doing a full deployment. Please proceed with applying the theme.`
        : `[Remote]: Force release of all songs from GH. Skip incremental deployments by doing a full deployment. Please proceed with applying the theme.`,
    );
    await uploadAssetsToGDrive(
      client,
      rootFolderId,
      getConvertedAndWrittenToLocalOutDirSongs(songs, stagingDir, config, log),
      versionedDir,
      manifestFilePath,
      undefined,
      log,
      openFile,
    );

    return;
  }

  const previousDir = getPreviousDeploymentDirectory(
    deploymentDate,
    previousDeployments,
  );
  const previousDirId = previousDeployments.find(
    ({ deploymentDir }) => deploymentDir === previousDir,
  )?.id as string;
  const { hasChanges, changedSongs, newOrUpdatedSongs, toBeRemovedFileNames } =
    planIncrementalRelease(
      songs,
      manifest,
      await getPreviousManifestFileBy(client, previousDirId),
    );

  if (!hasChanges) {
    log(
      `[Remote]: Skip incremental local deployments as no changes have been found between the last two versions.`,
    );

    return;
  }

  const obsoleteSongsFilePath = path.join(
    stagingDir,
    SONGS_TO_BE_DELETED_FILE_NAME,
  );
  fs.writeFileSync(obsoleteSongsFilePath, JSON.stringify(toBeRemovedFileNames));

  log(chalk.green(JSON.stringify(versionedDir)));
  log(chalk.green(JSON.stringify(newOrUpdatedSongs)));
  log(chalk.red(JSON.stringify(toBeRemovedFileNames)));

  await uploadAssetsToGDrive(
    client,
    rootFolderId,
    getConvertedAndWrittenToLocalOutDirSongs(
      changedSongs,
      stagingDir,
      config,
      log,
    ),
    versionedDir,
    manifestFilePath,
    obsoleteSongsFilePath,
    log,
    openFile,
  );
};
