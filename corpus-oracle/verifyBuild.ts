import fs from 'fs';
import path from 'path';
import type { Presentation } from '../proto/presentation';
import {
  addMismatch,
  checkPresentationUuids,
  comparePresentations,
  compareValues,
  Mismatches,
} from './comparePresentations';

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
    compareValues(
      { inventory, updatedOn: path.basename(deploymentDir) },
      JSON.parse(fs.readFileSync(path.join(deploymentDir, MANIFEST), 'utf8')),
      mismatches,
      undefined,
      'manifest',
    );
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
 */
export const verifyBuild = ({
  deploymentDir,
  referenceDir,
  inventory,
  macroUuid,
  codec,
  usedUuids,
}: {
  deploymentDir: string;
  referenceDir?: string;
  inventory: InventoryRow[];
  macroUuid: string;
  codec: PresentationCodec;
  usedUuids: Set<string>;
}) => {
  const mismatches: Mismatches = new Map();
  const uuidCountBefore = usedUuids.size;
  let songs = 0;

  checkBuildInventory(deploymentDir, inventory, mismatches);

  inventory.forEach(({ fileName }) => {
    const proFileName = toProFileName(fileName);
    const filePath = path.join(deploymentDir, proFileName);

    if (!fs.existsSync(filePath)) {
      return;
    }

    const presentation = decodePresentation(filePath, codec, mismatches);
    checkPresentationUuids(presentation, macroUuid, usedUuids, mismatches);

    if (referenceDir) {
      comparePresentations(
        codec.decode(fs.readFileSync(path.join(referenceDir, proFileName))),
        presentation,
        mismatches,
      );
    }
    songs += 1;
  });

  return {
    songs,
    newUuids: usedUuids.size - uuidCountBefore,
    mismatches: Object.fromEntries([...mismatches].sort()),
  };
};
