import fs from 'fs';
import path from 'path';
import {
  canHostNegativeControls,
  NEGATIVE_CONTROLS,
} from './negativeControls.js';
import {
  InventoryRow,
  PresentationCodec,
  toProFileName,
  verifyBuild,
} from './verifyBuild.js';

export const EDITED_SONG_RTF_MISMATCH =
  'edited song: cues[].actions[].slide.presentation.baseSlide.elements[].element.text.rtfData: bytes differ';

type BuildReport = ReturnType<typeof verifyBuild>;

/** Verifies the builds of the pinned converter and of the candidate. */
export const verifyAllBuilds = ({
  dirs,
  inventory,
  editedInventory,
  editedFileName,
  scratchDir,
  macroUuid,
  year,
  codec,
}: {
  dirs: {
    baseline: string;
    baselineRepeat: string;
    candidate: string;
    candidateRepeat: string;
    baselineEdit: string;
    candidateEdit: string;
  };
  inventory: InventoryRow[];
  editedInventory: InventoryRow[];
  editedFileName: string;
  scratchDir: string;
  macroUuid: string;
  year: number;
  codec: PresentationCodec;
}) => {
  const usedUuids = new Set<string>();
  const shared = { inventory, macroUuid, year, codec, usedUuids };
  const isClean = ({ songs, mismatches }: BuildReport) =>
    songs === inventory.length && Object.keys(mismatches).length === 0;

  const reference = verifyBuild({ ...shared, deploymentDir: dirs.baseline });
  const referenceUuids = new Set(usedUuids);
  const compareWithBaseline = (deploymentDir: string) =>
    verifyBuild({ ...shared, deploymentDir, referenceDir: dirs.baseline });
  const builds = {
    reference,
    'baseline vs baseline': compareWithBaseline(dirs.baselineRepeat),
    'baseline vs candidate': compareWithBaseline(dirs.candidate),
    'baseline vs repeated candidate': compareWithBaseline(dirs.candidateRepeat),
  };
  const baselineEdit = verifyBuild({
    ...shared,
    inventory: editedInventory,
    deploymentDir: dirs.baselineEdit,
    referenceDir: dirs.baseline,
    editedFileName,
  });
  const candidateEdit = verifyBuild({
    ...shared,
    inventory: editedInventory,
    deploymentDir: dirs.candidateEdit,
    referenceDir: dirs.baselineEdit,
  });

  const runNegativeControls = () => {
    // The controls test this verification, so they damage a build known to be
    // good. A broken candidate then cannot keep them from running.
    if (!isClean(reference) || !isClean(builds['baseline vs baseline'])) {
      return [];
    }

    const hostFileName = inventory
      .map(({ fileName }) => toProFileName(fileName))
      .find((fileName) =>
        canHostNegativeControls(
          codec.decode(fs.readFileSync(path.join(dirs.baseline, fileName))),
        ),
      );

    if (!hostFileName) {
      return [];
    }

    return NEGATIVE_CONTROLS.map(({ name, expected, tamper }) => {
      const parentDir = fs.mkdtempSync(path.join(scratchDir, 'control-'));
      const deploymentDir = path.join(
        parentDir,
        path.basename(dirs.baselineRepeat),
      );
      fs.cpSync(dirs.baselineRepeat, deploymentDir, { recursive: true });
      tamper(
        {
          deploymentDir,
          songFilePath: path.join(deploymentDir, hostFileName),
          otherBuildSongFilePath: path.join(dirs.baseline, hostFileName),
        },
        codec,
      );
      const { mismatches } = verifyBuild({
        ...shared,
        deploymentDir,
        referenceDir: dirs.baseline,
        usedUuids: new Set(referenceUuids),
      });
      fs.rmSync(parentDir, { recursive: true });

      return {
        name,
        rejectedAsExpected:
          Object.keys(mismatches).join('\n') === expected.join('\n'),
        mismatches,
      };
    });
  };
  const controls = runNegativeControls();

  return {
    passed:
      Object.values(builds).every(isClean) &&
      baselineEdit.songs === inventory.length &&
      JSON.stringify(baselineEdit.mismatches) ===
        JSON.stringify({ [EDITED_SONG_RTF_MISMATCH]: 1 }) &&
      isClean(candidateEdit) &&
      controls.length === NEGATIVE_CONTROLS.length &&
      controls.every(({ rejectedAsExpected }) => rejectedAsExpected),
    builds,
    edits: {
      'baseline vs edited baseline': baselineEdit,
      'edited baseline vs edited candidate': candidateEdit,
    },
    distinctUuids: usedUuids.size,
    controls,
  };
};
