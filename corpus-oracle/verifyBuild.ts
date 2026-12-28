import fs from 'fs';
import path from 'path';
import type { Presentation } from '../proto/presentation.js';
import {
  addMismatch,
  checkPresentationUuids,
  comparePresentations,
  compareValues,
  Mismatches,
} from './comparePresentations.js';

export type PresentationCodec = Pick<typeof Presentation, 'decode' | 'encode'>;

export type InventoryRow = {
  id: string;
  fileName: string;
  contentHash: string;
};

/** An error whose message is safe to print: no song content, names or IDs. */
export class OracleError extends Error {}

const MANIFEST = 'manifest.json';

export const toProFileName = (fileName: string) =>
  fileName.replace(/\.txt$/i, '.pro');

/** A fresh output root holds exactly one deployment folder. */
export const getOnlyDeploymentDir = (outputRoot: string) => {
  const entries = fs.readdirSync(outputRoot);

  if (entries.length !== 1) {
    throw new OracleError(
      `Expected one deployment folder, found ${entries.length}.`,
    );
  }

  return path.join(outputRoot, entries[0]);
};

/** Errors of a damaged file are dropped, because they can quote its content. */
const readOrReport = <T>(read: () => T, report: () => void) => {
  try {
    return read();
  } catch {
    report();
    return undefined;
  }
};

const checkBuildInventory = (
  deploymentDir: string,
  inventory: InventoryRow[],
  mismatches: Mismatches,
) => {
  const fileNames = new Set(fs.readdirSync(deploymentDir));
  const expectedFileNames = new Set([
    MANIFEST,
    ...inventory.map(({ fileName }) => toProFileName(fileName)),
  ]);

  expectedFileNames.forEach((fileName) => {
    if (!fileNames.has(fileName)) {
      addMismatch(mismatches, 'files', 'missing');
    }
  });
  fileNames.forEach((fileName) => {
    if (!expectedFileNames.has(fileName)) {
      addMismatch(mismatches, 'files', 'unexpected');
    }
  });

  if (fileNames.has(MANIFEST)) {
    const manifest = readOrReport(
      () =>
        JSON.parse(fs.readFileSync(path.join(deploymentDir, MANIFEST), 'utf8')),
      () => addMismatch(mismatches, 'manifest', 'cannot be read'),
    );

    if (manifest !== undefined) {
      compareValues(
        { inventory, updatedOn: path.basename(deploymentDir) },
        manifest,
        mismatches,
        undefined,
        'manifest',
      );
    }
  }
};

const checkFolderName = (
  deploymentDir: string,
  year: number,
  mismatches: Mismatches,
) => {
  const [, date, time] =
    /^(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}:\d{2})$/.exec(
      path.basename(deploymentDir),
    ) ?? [];
  const isoDate = `${date}T${time}.000Z`;
  const parsedDate = new Date(isoDate);

  // Comparing with the parsed date rejects days such as February 30.
  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString() !== isoDate
  ) {
    addMismatch(mismatches, 'folder', 'is not a deployment timestamp');
    return;
  }
  if (parsedDate.getUTCFullYear() !== year) {
    addMismatch(mismatches, 'folder', 'is not from the build year');
  }
};

const decodePresentation = (
  filePath: string,
  codec: PresentationCodec,
  mismatches: Mismatches,
) => {
  const bytes = fs.readFileSync(filePath);
  const presentation = codec.decode(bytes);

  // The decoder skips unknown fields silently, so nothing may get lost here.
  if (Buffer.compare(bytes, codec.encode(presentation).finish()) !== 0) {
    addMismatch(mismatches, 'presentation', 're-encoding changes the bytes');
  }

  return presentation;
};

/**
 * Verifies a full build against an independent inventory and, when given, song
 * by song against a reference build. `usedUuids` collects the generated UUIDs,
 * so sharing it between calls proves that no build repeats those of another.
 * Differences of `editedFileName` from the reference are reported separately.
 */
export const verifyBuild = ({
  deploymentDir,
  referenceDir,
  inventory,
  macroUuid,
  year,
  codec,
  usedUuids,
  editedFileName,
}: {
  deploymentDir: string;
  referenceDir?: string;
  inventory: InventoryRow[];
  macroUuid: string;
  year: number;
  codec: PresentationCodec;
  usedUuids: Set<string>;
  editedFileName?: string;
}) => {
  const mismatches: Mismatches = new Map();
  const uuidCountBefore = usedUuids.size;
  let songs = 0;

  checkFolderName(deploymentDir, year, mismatches);
  checkBuildInventory(deploymentDir, inventory, mismatches);

  inventory.forEach(({ fileName }) => {
    const proFileName = toProFileName(fileName);
    const filePath = path.join(deploymentDir, proFileName);

    if (!fs.existsSync(filePath)) {
      return;
    }

    const presentation = readOrReport(
      () => decodePresentation(filePath, codec, mismatches),
      () => addMismatch(mismatches, 'presentation', 'cannot be decoded'),
    );

    if (!presentation) {
      return;
    }
    checkPresentationUuids(presentation, macroUuid, usedUuids, mismatches);

    if (referenceDir) {
      const reference = readOrReport(
        () =>
          codec.decode(fs.readFileSync(path.join(referenceDir, proFileName))),
        () => addMismatch(mismatches, 'reference', 'cannot be decoded'),
      );
      const differences: Mismatches = new Map();

      if (reference) {
        comparePresentations(reference, presentation, differences);
      }
      differences.forEach((count, difference) => {
        const key =
          fileName === editedFileName
            ? `edited song: ${difference}`
            : difference;
        mismatches.set(key, (mismatches.get(key) ?? 0) + count);
      });
    }
    songs += 1;
  });

  return {
    songs,
    newUuids: usedUuids.size - uuidCountBefore,
    mismatches: Object.fromEntries([...mismatches].sort()),
  };
};
