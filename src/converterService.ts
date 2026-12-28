import fs from 'fs';
import path from 'path';
import lodash from 'lodash';
import recursive from 'recursive-readdir';
import { compileSong } from './compileSong.js';
import { Config } from './proPresenter7SongConverter.js';
import { DS_STORE_FILE, PRO_EXTENSION } from './constants.js';
import { getClosestVersionedDir, getVersionedDir, type Log } from './core.js';
import {
  ConvertedFileStats,
  DeployableSong,
  ReleasableSong,
  SongManifest,
  SongsInventoryManifest,
} from './types.js';
import { parseSong } from './songsParser.js';

const { isEmpty, isEqual } = lodash;

const TXT_EXTENSION_END_REGEX = /\.txt$/i;

export const toOutputProFileName = (fileName: string) =>
  fileName.replace(TXT_EXTENSION_END_REGEX, PRO_EXTENSION);

export const toNormalizedOutputFileName = (fileName: string) =>
  toOutputProFileName(fileName).normalize('NFC').toLowerCase();

export type OutputFileNameCollision = {
  normalizedOutputFileName: string;
  entries: {
    id: string;
    fileName: string;
    sourceFilePath?: string;
  }[];
};

export const findOutputFileNameCollisions = (
  songs: ReleasableSong[],
): OutputFileNameCollision[] => {
  const byOutputName = songs.reduce(
    (groups, { fileName, sourceFilePath, song }) => {
      const key = toNormalizedOutputFileName(fileName);
      const entries = groups.get(key) ?? [];

      entries.push({
        id: song.id,
        fileName,
        sourceFilePath,
      });
      groups.set(key, entries);

      return groups;
    },
    new Map<string, OutputFileNameCollision['entries']>(),
  );

  return Array.from(byOutputName.entries())
    .filter(([, entries]) => entries.length > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([normalizedOutputFileName, entries]) => ({
      normalizedOutputFileName,
      entries: [...entries].sort((a, b) =>
        (a.sourceFilePath ?? a.fileName).localeCompare(
          b.sourceFilePath ?? b.fileName,
        ),
      ),
    }));
};

export const assertUniqueOutputFileNames = (songs: ReleasableSong[]) => {
  const collisions = findOutputFileNameCollisions(songs);

  if (isEmpty(collisions)) {
    return;
  }

  const details = collisions
    .map(
      ({ normalizedOutputFileName, entries }) =>
        `"${normalizedOutputFileName}": ${entries
          .map(
            ({ id, fileName, sourceFilePath }) =>
              `${sourceFilePath ?? fileName} (id: ${id})`,
          )
          .join(', ')}`,
    )
    .join('; ');

  throw new Error(
    `Duplicate output .pro file names detected after Unicode NFC normalization and case folding: ${details}`,
  );
};

export const getConvertedAndWrittenToLocalOutDirSongs = (
  songsToGenerate: ReleasableSong[],
  dir: string,
  config: Config,
  log: Log = console.log,
) => {
  assertUniqueOutputFileNames(songsToGenerate);

  return songsToGenerate.map(({ fileName, song }) => {
    const songFileName = toOutputProFileName(fileName);
    const songFilePath = path.join(dir, songFileName);

    fs.writeFileSync(songFilePath, compileSong(song, config));

    log(`Successfully converted "${songFilePath}" in the "${dir}" directory.`);

    return {
      songFileName,
      songFilePath,
    } as ConvertedFileStats;
  });
};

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
  const currentManifestHashMap = transformManifestToHashMapForFasterRetrievals(
    newManifest.inventory,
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

    return isNewSong || isExistingSongChanged || isFileNameChanged;
  });

  const toBeRemovedFileNames = previousManifest.inventory
    .filter(
      ({ id, fileName }) =>
        // File-name has changed
        !isEqual(currentManifestHashMap[id]?.fileName, fileName),
    )
    .map(({ id }) => previousManifestHashMap[id]?.fileName);

  return {
    newOrUpdatedSongs,
    toBeRemovedFileNames,
  };
};

export const getDeployableSongs = async (sourceDir: string) =>
  (await recursive(sourceDir, [DS_STORE_FILE])).map((filePath) => {
    const fileAsText = fs.readFileSync(filePath).toString();
    const fileName = path.basename(filePath);
    const sourceFilePath = path.relative(sourceDir, filePath);
    const song = parseSong(fileAsText);

    return { song, fileName, fileAsText, sourceFilePath } as DeployableSong;
  });
