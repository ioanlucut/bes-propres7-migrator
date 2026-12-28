import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createSongFileContent,
  deploymentConfigFixture,
} from '../mocks/deployment.js';
import { Presentation } from '../proto/presentation.js';
import { convertSongsToPP7FormatLocally } from '../src/localConverterRunner.js';
import { NEGATIVE_CONTROLS } from './negativeControls.js';
import { verifyAllBuilds } from './verifyAllBuilds.js';
import { getOnlyDeploymentDir, verifyBuild } from './verifyBuild.js';

const INVENTORY = ['A', 'B', 'C'].map((id) => ({
  id,
  fileName: `Song ${id}.txt`,
  contentHash: `HASH_${id}`,
}));

const DEPLOYMENT_DATE = new Date(2024, 3, 9, 17, 18, 5);
const YEAR = 2024;
const CONFIG = {
  ...deploymentConfigFixture,
  refMacroId: '22222222-2222-4222-8222-222222222222',
};
const PRIVATE_NAME = 'PRIVATE_SENTINEL';
// Neither JSON nor protobuf: field 1 claims 127 bytes, more than there are.
const MALFORMED_CONTENT = `\n\x7f${PRIVATE_NAME}`;
const RTF_MISMATCH =
  'cues[].actions[].slide.presentation.baseSlide.elements[].element.text.rtfData: bytes differ';

describe('corpus oracle', () => {
  let tempDir: string;
  let sourceDir: string;
  let buildCount: number;

  const writeSong = (id: string, contentHash: string, chorus?: string) =>
    fs.writeFileSync(
      path.join(sourceDir, `Song ${id}.txt`),
      createSongFileContent(id, contentHash, chorus),
    );

  const build = async () => {
    const baseLocalDir = path.join(tempDir, `out-${buildCount++}`);
    fs.mkdirSync(baseLocalDir);
    await convertSongsToPP7FormatLocally({
      sourceDir,
      baseLocalDir,
      config: CONFIG,
    });
    return getOnlyDeploymentDir(baseLocalDir);
  };

  const verify = (
    deploymentDir: string,
    usedUuids: Set<string>,
    referenceDir?: string,
  ) =>
    verifyBuild({
      deploymentDir,
      referenceDir,
      inventory: INVENTORY,
      macroUuid: CONFIG.refMacroId,
      year: YEAR,
      codec: Presentation,
      usedUuids,
    });

  const compare = (referenceDir: string, deploymentDir: string) => {
    const usedUuids = new Set<string>();

    expect(verify(referenceDir, usedUuids).mismatches).toEqual({});
    return verify(deploymentDir, usedUuids, referenceDir);
  };

  const changeManifest = (
    deploymentDir: string,
    change: (manifest: Record<string, unknown>) => void,
  ) => {
    const manifestPath = path.join(deploymentDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    change(manifest);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  };

  beforeEach(() => {
    // File-system callbacks rely on the real `nextTick` and `setImmediate`.
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(DEPLOYMENT_DATE);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-oracle-spec-'));
    sourceDir = path.join(tempDir, 'songs');
    buildCount = 0;
    fs.mkdirSync(sourceDir);
    INVENTORY.forEach(({ id, contentHash }) => writeSong(id, contentHash));
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('accepts independent conversions that differ only in their random UUIDs', async () => {
    const report = compare(await build(), await build());

    expect(report).toEqual({
      songs: 3,
      // 1 presentation, 1 arrangement, 6 for the intro and 5 for each section
      newUuids: 3 * (1 + 1 + 6 + 2 * 5),
      mismatches: {},
    });
  });

  it('reports only the text and its hash for an edit that keeps the structure', async () => {
    const before = await build();
    writeSong('B', '2', 'Another chorus');

    expect(compare(before, await build()).mismatches).toEqual({
      [RTF_MISMATCH]: 1,
      'manifest.inventory[].contentHash: value differs': 1,
    });
  });

  it.each(NEGATIVE_CONTROLS)(
    'rejects a build when $name',
    async ({ tamper, expected }) => {
      const expectedDir = await build();
      const deploymentDir = await build();
      tamper(
        {
          deploymentDir,
          songFilePath: path.join(deploymentDir, 'Song B.pro'),
          otherBuildSongFilePath: path.join(expectedDir, 'Song B.pro'),
        },
        Presentation,
      );

      expect(
        Object.keys(compare(expectedDir, deploymentDir).mismatches),
      ).toEqual(expected);
    },
  );

  it('rejects two group IDs that collide even when the arrangement follows them', async () => {
    const expectedDir = await build();
    const deploymentDir = await build();
    const songFilePath = path.join(deploymentDir, 'Song B.pro');
    const presentation = Presentation.decode(fs.readFileSync(songFilePath));
    const [, first, second] = presentation.cueGroups;
    presentation.arrangements[0].groupIdentifiers[2] =
      presentation.arrangements[0].groupIdentifiers[1];
    if (first.group && second.group) {
      second.group.uuid = first.group.uuid;
    }
    fs.writeFileSync(songFilePath, Presentation.encode(presentation).finish());

    expect(compare(expectedDir, deploymentDir).mismatches).toEqual({
      'arrangements[].groupIdentifiers[]: reference points elsewhere': 1,
      'cueGroups[].group.uuid: UUID is not fresh': 1,
      'cueGroups[].group.uuid: UUID mapping is not one-to-one': 1,
    });
  });

  it.each([PRIVATE_NAME, 'constructor', 'toString', '__proto__'])(
    'counts the unexpected manifest property %s without naming it',
    async (name) => {
      const expectedDir = await build();
      const deploymentDir = await build();
      const property = `${JSON.stringify(name)}:"${PRIVATE_NAME}",`;
      const manifestPath = path.join(deploymentDir, 'manifest.json');
      fs.writeFileSync(
        manifestPath,
        fs
          .readFileSync(manifestPath, 'utf8')
          .replace(/^\{/, `{${property}`)
          .replace('[{', `[{${property}`),
      );

      const { mismatches } = compare(expectedDir, deploymentDir);

      expect(mismatches).toEqual({
        'manifest.<unknown>: is unexpected': 1,
        'manifest.inventory[].<unknown>: is unexpected': 1,
      });
    },
  );

  it('reports an expected manifest property that is missing', async () => {
    const expectedDir = await build();
    const deploymentDir = await build();
    changeManifest(deploymentDir, (manifest) => delete manifest.updatedOn);

    expect(compare(expectedDir, deploymentDir).mismatches).toEqual({
      'manifest.updatedOn: is missing': 1,
    });
  });

  it.each([
    ['manifest.json', 'manifest: cannot be read'],
    ['Song B.pro', 'presentation: cannot be decoded'],
  ])('reports a malformed %s without its content', async (name, mismatch) => {
    const expectedDir = await build();
    const deploymentDir = await build();
    fs.writeFileSync(path.join(deploymentDir, name), MALFORMED_CONTENT);

    expect(compare(expectedDir, deploymentDir).mismatches).toEqual({
      [mismatch]: 1,
    });
  });

  it.each([
    ['2024-04-09', 'folder: is not a deployment timestamp'],
    ['2024-4-9-17:18:05', 'folder: is not a deployment timestamp'],
    ['2024-02-30-17:18:05', 'folder: is not a deployment timestamp'],
    ['2024-04-09-24:18:05', 'folder: is not a deployment timestamp'],
    ['2023-04-09-17:18:05', 'folder: is not from the build year'],
  ])(
    'rejects the folder %s even when the manifest agrees',
    async (name, mismatch) => {
      const expectedDir = await build();
      const builtDir = await build();
      const deploymentDir = path.join(path.dirname(builtDir), name);
      fs.renameSync(builtDir, deploymentDir);
      changeManifest(deploymentDir, (manifest) => {
        manifest.updatedOn = name;
      });

      expect(compare(expectedDir, deploymentDir).mismatches).toEqual({
        [mismatch]: 1,
      });
    },
  );

  describe('verifyAllBuilds', () => {
    const EDITED_FILE_NAME = 'Song B.txt';
    const EDITED_INVENTORY = INVENTORY.map((row) =>
      row.fileName === EDITED_FILE_NAME
        ? { ...row, contentHash: 'HASH_EDITED' }
        : row,
    );

    const buildAll = async () => {
      const unedited = {
        baseline: await build(),
        baselineRepeat: await build(),
        candidate: await build(),
        candidateRepeat: await build(),
      };
      writeSong('B', 'HASH_EDITED', 'Another chorus');
      return {
        ...unedited,
        baselineEdit: await build(),
        candidateEdit: await build(),
      };
    };

    const verifyAll = (dirs: Awaited<ReturnType<typeof buildAll>>) =>
      verifyAllBuilds({
        dirs,
        inventory: INVENTORY,
        editedInventory: EDITED_INVENTORY,
        editedFileName: EDITED_FILE_NAME,
        scratchDir: tempDir,
        macroUuid: CONFIG.refMacroId,
        year: YEAR,
        codec: Presentation,
      });

    it('passes equivalent builds and rejects every negative control', async () => {
      const report = verifyAll(await buildAll());

      expect(report.passed).toBe(true);
      expect(report.controls).toHaveLength(NEGATIVE_CONTROLS.length);
      expect(report.edits['baseline vs edited baseline'].mismatches).toEqual({
        [`edited song: ${RTF_MISMATCH}`]: 1,
      });
      expect(
        report.edits['edited baseline vs edited candidate'].mismatches,
      ).toEqual({});
    });

    it.each([
      ['manifest.json', 'files: missing'],
      ['Song A.pro', 'files: missing'],
      ['Song B.pro', 'files: missing'],
    ])(
      'keeps the full report when the candidate lacks %s',
      async (name, mismatch) => {
        const dirs = await buildAll();
        fs.rmSync(path.join(dirs.candidate, name));

        const report = verifyAll(dirs);

        expect(report.passed).toBe(false);
        expect(report.builds['baseline vs candidate'].mismatches).toEqual({
          [mismatch]: 1,
        });
        expect(
          report.controls.every(({ rejectedAsExpected }) => rejectedAsExpected),
        ).toBe(true);
      },
    );

    it.each(['manifest.json', 'Song A.pro'])(
      'skips the controls but still reports when the baseline lacks %s',
      async (name) => {
        const dirs = await buildAll();
        fs.rmSync(path.join(dirs.baseline, name));

        const report = verifyAll(dirs);

        expect(report.passed).toBe(false);
        expect(report.builds.reference.mismatches).toEqual({
          'files: missing': 1,
        });
        expect(report.controls).toEqual([]);
      },
    );

    it('rejects a candidate that converts the edited text differently', async () => {
      const dirs = await buildAll();
      writeSong('B', 'HASH_EDITED', 'A wrong chorus');

      const report = verifyAll({ ...dirs, candidateEdit: await build() });

      expect(report.passed).toBe(false);
      expect(
        report.edits['edited baseline vs edited candidate'].mismatches,
      ).toEqual({ [RTF_MISMATCH]: 1 });
    });

    it('rejects an edit that changes another song than intended', async () => {
      const dirs = await buildAll();
      writeSong('B', 'HASH_EDITED');
      writeSong('C', 'HASH_C', 'Another chorus');

      const report = verifyAll({
        ...dirs,
        baselineEdit: await build(),
        candidateEdit: await build(),
      });

      expect(report.passed).toBe(false);
      expect(report.edits['baseline vs edited baseline'].mismatches).toEqual({
        [RTF_MISMATCH]: 1,
      });
    });

    it('rejects an edited candidate that reuses UUIDs of an earlier build', async () => {
      const dirs = await buildAll();
      fs.copyFileSync(
        path.join(dirs.candidate, 'Song A.pro'),
        path.join(dirs.candidateEdit, 'Song A.pro'),
      );

      const report = verifyAll(dirs);

      expect(report.passed).toBe(false);
      expect(
        report.edits['edited baseline vs edited candidate'].mismatches,
      ).toMatchObject({ 'uuid: UUID is not fresh': 1 });
    });
  });
});
