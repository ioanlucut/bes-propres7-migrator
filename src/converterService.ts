import fs from 'fs';
import path from 'path';
import { groupBy, isEmpty, isEqual, sortBy, uniq } from 'lodash';
import recursive from 'recursive-readdir';
import { Presentation } from '../proto/presentation';
import {
  Config,
  convertSongToProPresenter7,
} from './proPresenter7SongConverter';
import {
  DS_STORE_FILE,
  MANIFEST_FILE_NAME,
  PRO_EXTENSION,
  SONGS_TO_BE_DELETED_FILE_NAME,
} from './constants';
import {
  getClosestVersionedDir,
  getVersionedDir,
  parseDateFromVersionedDir,
} from './core';
import {
  ConvertedFileStats,
  DeployableSong,
  SongManifest,
  SongsInventoryManifest,
} from './types';
import { parseSong } from './songsParser';
import { generateManifest } from './manifestGenerator';

const TRAILING_TXT_EXTENSION = /\.txt$/i;

export const toProPresenterFileName = (fileName: string) =>
  fileName.replace(TRAILING_TXT_EXTENSION, PRO_EXTENSION);

// NFC + lowercase, the same key ProPresenter builds for `core_path_key`; the macOS sync engine uses the same rule.
export const normalizeOutputFileNameKey = (fileName: string) => {
  const outputFileName = toProPresenterFileName(fileName);
  if (!outputFileName.toLowerCase().endsWith(PRO_EXTENSION)) {
    return outputFileName.normalize('NFC').toLowerCase();
  }
  const stem = outputFileName.slice(0, -PRO_EXTENSION.length);
  return stem.normalize('NFC').toLowerCase() + PRO_EXTENSION;
};

const getCollidingGroups = <T extends { fileName: string }>(entries: T[]) =>
  Object.entries(
    groupBy(entries, ({ fileName }) => normalizeOutputFileNameKey(fileName)),
  ).filter(([, group]) => group.length > 1);

export const assertNoOutputFileNameCollisions = (songs: DeployableSong[]) => {
  const collidingGroups = getCollidingGroups(songs);

  if (isEmpty(collidingGroups)) {
    return;
  }

  const details = collidingGroups
    .map(
      ([outputFileName, group]) =>
        `"${outputFileName}" is written by: ${sortBy(group, [
          'sourcePath',
          'fileName',
        ])
          .map(
            ({ song: { id }, fileName, sourcePath }) =>
              `{id: ${id}, fileName: "${fileName}"${
                sourcePath ? `, sourcePath: "${sourcePath}"` : ''
              }}`,
          )
          .join(', ')}`,
    )
    .join('; ');

  throw new Error(
    `Several songs would write the same .pro file (ProPresenter ignores case and Unicode composition); rename them: ${details}`,
  );
};

export const getConvertedAndWrittenToLocalOutDirSongs = (
  songsToGenerate: DeployableSong[],
  dir: string,
  config: Config,
) =>
  songsToGenerate.map(({ fileName, song }) => {
    const songInProPresenter7Format = convertSongToProPresenter7(song, config);

    const songFileName = toProPresenterFileName(fileName);
    const songFilePath = path.join(dir, songFileName);

    fs.writeFileSync(
      songFilePath,
      Buffer.from(Presentation.encode(songInProPresenter7Format).finish()),
    );

    console.log(
      `Successfully converted "${songFilePath}" in the "${dir}" directory.`,
    );

    return {
      songFileName,
      songFilePath,
    } as ConvertedFileStats;
  });

export const getPreviousDeploymentDirectory = (
  deploymentDate: Date,
  allPreviousDeploymentDirs: {
    deploymentDirDate: Date;
    deploymentDir: string;
  }[],
) => {
  const previousDeploymentDirDate = getClosestVersionedDir(
    deploymentDate,
    allPreviousDeploymentDirs.map(({ deploymentDirDate }) => deploymentDirDate),
  );

  return getVersionedDir(previousDeploymentDirDate);
};

export const transformManifestToHashMapForFasterRetrievals = (
  songManifests: SongManifest[],
) =>
  songManifests.reduce(
    (accumulator, entry) => ({
      ...accumulator,
      [entry.id]: entry,
    }),
    {} as {
      [id: string]: SongManifest;
    },
  );

export const getSongDiffFromManifest = (
  newManifest: SongsInventoryManifest,
  previousManifest: SongsInventoryManifest,
) => {
  const previousManifestHashMap = transformManifestToHashMapForFasterRetrievals(
    previousManifest.inventory,
  );

  // A legacy manifest may hold songs that overwrote each other's .pro file; regenerate all of them
  const previouslyCollidingIds = new Set(
    getCollidingGroups(previousManifest.inventory).flatMap(([, group]) =>
      group.map(({ id }) => id),
    ),
  );

  const newOrUpdatedSongs = newManifest.inventory.filter(function ({
    id,
    fileName,
    contentHash,
  }) {
    const maybePreviousSong = previousManifestHashMap[id];
    const isNewSong = !maybePreviousSong;
    const isExistingSongChanged =
      !isNewSong && !isEqual(maybePreviousSong?.contentHash, contentHash);
    const isFileNameChanged =
      !isNewSong && !isEqual(previousManifestHashMap[id]?.fileName, fileName);
    const wasColliding = previouslyCollidingIds.has(id);

    return (
      isNewSong || isExistingSongChanged || isFileNameChanged || wasColliding
    );
  });

  const currentWritersByOutputFileNameKey = groupBy(
    newManifest.inventory,
    ({ fileName }) => normalizeOutputFileNameKey(fileName),
  );
  const isStillWritten = ({ id, fileName }: SongManifest) => {
    const writers =
      currentWritersByOutputFileNameKey[normalizeOutputFileNameKey(fileName)];
    return writers?.some(
      (writer) =>
        writer.id !== id ||
        toProPresenterFileName(writer.fileName) ===
          toProPresenterFileName(fileName),
    );
  };

  const toBeRemovedFileNames = uniq(
    previousManifest.inventory
      .filter((song) => !isStillWritten(song))
      .map(({ fileName }) => fileName),
  );

  return {
    newOrUpdatedSongs,
    toBeRemovedFileNames,
  };
};

export const getDeployableSongs = async (sourceDir: string) =>
  (await recursive(sourceDir, [DS_STORE_FILE])).map((filePath) => {
    const fileAsText = fs.readFileSync(filePath).toString();
    const fileName = path.basename(filePath);
    const sourcePath = path.relative(sourceDir, filePath);
    const song = parseSong(fileAsText);

    return { song, fileName, fileAsText, sourcePath } as DeployableSong;
  });

export const getBasicDeploymentInfo = async (
  sourceDir: string,
  baseLocalDir: string,
) => {
  const versionedDir = getVersionedDir();
  const deploymentDate = parseDateFromVersionedDir(versionedDir);
  const deploymentVersionedDir = `${baseLocalDir}/${versionedDir}`;

  // ---
  // Current deployment
  const deployableSongs = await getDeployableSongs(sourceDir);

  const problematicSongs = deployableSongs.filter(({ song }) => !song.id);
  if (!isEmpty(problematicSongs)) {
    throw new Error(
      `The following songs are missing an ID: ${JSON.stringify(
        problematicSongs.map(({ fileName }) => fileName),
      )}`,
    );
  }

  assertNoOutputFileNameCollisions(deployableSongs);

  const currentManifest = {
    inventory: await generateManifest(deployableSongs),
    updatedOn: versionedDir,
  } as SongsInventoryManifest;

  const localManifestFilePath = path.join(
    deploymentVersionedDir,
    MANIFEST_FILE_NAME,
  );
  const localObsoleteSongsFilePath = path.join(
    deploymentVersionedDir,
    SONGS_TO_BE_DELETED_FILE_NAME,
  );

  return {
    versionedDir,
    deploymentDate,
    deploymentVersionedDir,
    deployableSongs,
    currentManifest,
    localManifestFilePath,
    localObsoleteSongsFilePath,
  };
};
