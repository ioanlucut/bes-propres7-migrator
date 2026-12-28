import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createSongFileContent,
  deploymentConfigFixture,
} from '../mocks/deployment';
import { Presentation } from '../proto/presentation';
import { convertSongsToPP7FormatLocally } from '../src/localConverterRunner';
import { getOnlyDeploymentDir, verifyBuild } from './verifyBuild';
import { NEGATIVE_CONTROLS } from './negativeControls';

const INVENTORY = ['A', 'B', 'C'].map((id) => ({
  id,
  fileName: `Song ${id}.txt`,
  contentHash: `HASH_${id}`,
}));

describe('verifyBuild', () => {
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
      config: deploymentConfigFixture,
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
      macroUuid: deploymentConfigFixture.refMacroId,
      codec: Presentation,
      usedUuids,
    });

  const compare = (referenceDir: string, deploymentDir: string) => {
    const usedUuids = new Set<string>();

    expect(verify(referenceDir, usedUuids).mismatches).toEqual({});
    return verify(deploymentDir, usedUuids, referenceDir);
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-oracle-spec-'));
    sourceDir = path.join(tempDir, 'songs');
    buildCount = 0;
    fs.mkdirSync(sourceDir);
    INVENTORY.forEach(({ id, contentHash }) => writeSong(id, contentHash));
    jest.spyOn(console, 'log').mockImplementation(jest.fn());
  });

  afterEach(() => {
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
      'cues[].actions[].slide.presentation.baseSlide.elements[].element.text.rtfData: bytes differ': 1,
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
});
