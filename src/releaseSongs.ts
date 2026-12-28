import fs from 'fs';
import fsExtra from 'fs-extra';
import path from 'path';
import assert from 'node:assert';
import lodash from 'lodash';
import chalk from 'chalk';
import type { Config } from './proPresenter7SongConverter.js';
import {
  DS_STORE_FILE,
  MANIFEST_FILE_NAME,
  SONGS_TO_BE_DELETED_FILE_NAME,
} from './constants.js';
import {
  getVersionedDir,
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
  type GDriveTarget,
  getExistingFoldersFromRoot,
  getPreviousManifestFileBy,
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
};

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

  assertUniqueOutputFileNames(songs);

  return { inventory: await generateManifest(songs), updatedOn };
};

const stageManifest = async ({
  songs,
  baseLocalDir,
  startedAt,
}: ReleaseInput) => {
  const versionedDir = getVersionedDir(startedAt);
  const stagingDir = `${baseLocalDir}/${versionedDir}`;
  const manifestFilePath = path.join(stagingDir, MANIFEST_FILE_NAME);
  const manifest = await createManifest(songs, versionedDir);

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
    manifest,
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

const readLocalManifest = (manifestFilePath: string) => {
  console.log(`Previous deployment manifest file path: ${manifestFilePath}.`);

  const manifest = JSON.parse(
    fs.readFileSync(manifestFilePath).toString(),
  ) as SongsInventoryManifest;

  logProcessingFile(manifestFilePath, 'Previous manifest inspection');
  logFileWithLinkInConsole(manifestFilePath);

  return manifest;
};

/** Releases loaded songs into a new folder of `baseLocalDir`. */
export const releaseSongsLocally = async (input: ReleaseInput) => {
  const { songs, config, baseLocalDir } = input;
  const { versionedDir, deploymentDate, stagingDir, manifest } =
    await stageManifest(input);

  const previousDeployments = fsExtra
    .readdirSync(baseLocalDir)
    .filter((name) => name !== DS_STORE_FILE && name !== versionedDir)
    .map((deploymentDir) => withDeploymentDate({ deploymentDir }));

  if (isEmpty(previousDeployments)) {
    console.log(
      `No previous deployment found in "${baseLocalDir}". Skip incremental deployments by doing a full deployment. Please proceed with a full manual import in PP7.`,
    );
    getConvertedAndWrittenToLocalOutDirSongs(songs, stagingDir, config);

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
      ),
    );

  if (!hasChanges) {
    console.log(
      `Skip incremental local deployments as no changes have been found between the last two versions.`,
    );

    return;
  }

  getConvertedAndWrittenToLocalOutDirSongs(changedSongs, stagingDir, config);

  if (!isEmpty(toBeRemovedFileNames)) {
    console.log(
      `The following songs have been removed: ${toBeRemovedFileNames} manually.`,
    );
  }
};

/** Stages loaded songs in `baseLocalDir`, then publishes them to Google Drive. */
export const releaseSongsToGDrive = async ({
  gDrive,
  force,
  ...input
}: ReleaseInput & { gDrive: GDriveTarget; force: boolean }) => {
  const { songs, config } = input;
  const {
    versionedDir,
    deploymentDate,
    stagingDir,
    manifestFilePath,
    manifest,
  } = await stageManifest(input);

  const previousDeployments = (await getExistingFoldersFromRoot(gDrive)).map(
    ({ id, folderName: deploymentDir }) =>
      withDeploymentDate({ id, deploymentDir }),
  );
  const isAFirstDeployment = isEmpty(previousDeployments);

  if (isAFirstDeployment || force) {
    console.log(
      isAFirstDeployment
        ? `[Remote]: No previous deployment found in. Skip incremental deployments by doing a full deployment. Please proceed with applying the theme.`
        : `[Remote]: Force release of all songs from GH. Skip incremental deployments by doing a full deployment. Please proceed with applying the theme.`,
    );
    await uploadAssetsToGDrive(
      gDrive,
      getConvertedAndWrittenToLocalOutDirSongs(songs, stagingDir, config),
      versionedDir,
      manifestFilePath,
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
      await getPreviousManifestFileBy(gDrive, previousDirId),
    );

  if (!hasChanges) {
    console.log(
      `[Remote]: Skip incremental local deployments as no changes have been found between the last two versions.`,
    );

    return;
  }

  const obsoleteSongsFilePath = path.join(
    stagingDir,
    SONGS_TO_BE_DELETED_FILE_NAME,
  );
  fs.writeFileSync(obsoleteSongsFilePath, JSON.stringify(toBeRemovedFileNames));

  console.log(chalk.green(JSON.stringify(versionedDir)));
  console.log(chalk.green(JSON.stringify(newOrUpdatedSongs)));
  console.log(chalk.red(JSON.stringify(toBeRemovedFileNames)));

  await uploadAssetsToGDrive(
    gDrive,
    getConvertedAndWrittenToLocalOutDirSongs(changedSongs, stagingDir, config),
    versionedDir,
    manifestFilePath,
    obsoleteSongsFilePath,
  );
};
