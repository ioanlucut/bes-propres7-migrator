import fs from 'fs';
import path from 'path';
import type { Presentation } from '../proto/presentation.js';
import type { PresentationCodec } from './verifyBuild.js';

type BuildFiles = {
  deploymentDir: string;
  songFilePath: string;
  otherBuildSongFilePath: string;
};

export type NegativeControl = {
  name: string;
  /** Exactly these mismatches, and no others, have to be reported. */
  expected: string[];
  tamper: (files: BuildFiles, codec: PresentationCodec) => void;
};

type Manifest = {
  inventory: { contentHash: string }[];
  updatedOn: string;
  [property: string]: unknown;
};

const FIXED_UUID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN_FIELD = Buffer.from([0xf8, 0x3f, 0x01]); // Field 1023, varint 1

const present = <T>(value: T | undefined) => {
  if (value === undefined) {
    throw new Error('The song is too small for this negative control.');
  }
  return value;
};

const getBaseSlide = (presentation: Presentation, cue: number, action = 0) =>
  present(
    presentation.cues[cue].actions[action].slide?.presentation?.baseSlide,
  );

const getRtfText = (presentation: Presentation) =>
  present(getBaseSlide(presentation, 1).elements[0].element?.text);

const inSong =
  (change: (presentation: Presentation) => void): NegativeControl['tamper'] =>
  ({ songFilePath }, codec) => {
    const presentation = codec.decode(fs.readFileSync(songFilePath));
    change(presentation);
    fs.writeFileSync(songFilePath, codec.encode(presentation).finish());
  };

const inManifest =
  (change: (manifest: Manifest) => void): NegativeControl['tamper'] =>
  ({ deploymentDir }) => {
    const manifestPath = path.join(deploymentDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    change(manifest);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  };

/** Each control needs a song with an intro and at least two sections. */
export const canHostNegativeControls = ({ cues }: Presentation) =>
  cues.length >= 3;

export const NEGATIVE_CONTROLS: NegativeControl[] = [
  {
    name: 'arrangement points to another valid group',
    expected: ['arrangements[].groupIdentifiers[]: reference points elsewhere'],
    tamper: inSong(({ arrangements, cueGroups }) => {
      const { groupIdentifiers } = arrangements[0];
      const other = cueGroups.find(
        ({ group }) => group?.uuid?.string !== groupIdentifiers[1].string,
      );
      groupIdentifiers[1] = present(other?.group?.uuid);
    }),
  },
  {
    name: 'cue group points to another valid cue',
    expected: ['cueGroups[].cueIdentifiers[]: reference points elsewhere'],
    tamper: inSong(({ cueGroups, cues }) => {
      cueGroups[1].cueIdentifiers[0] = present(cues[2].uuid);
    }),
  },
  {
    name: 'selected arrangement points to a group',
    expected: [
      'selectedArrangement: reference does not resolve',
      'selectedArrangement: reference points elsewhere',
    ],
    tamper: inSong((presentation) => {
      presentation.selectedArrangement = presentation.cueGroups[0].group?.uuid;
    }),
  },
  {
    name: 'two generated slide IDs collide',
    expected: [
      'cues[].actions[].slide.presentation.baseSlide.uuid: UUID is not fresh',
      'cues[].actions[].slide.presentation.baseSlide.uuid: UUID mapping is not one-to-one',
    ],
    tamper: inSong((presentation) => {
      getBaseSlide(presentation, 2).uuid = getBaseSlide(presentation, 1).uuid;
    }),
  },
  {
    name: 'intro actions stop sharing their slide ID',
    expected: [
      'cues[].actions[].slide.presentation.baseSlide.uuid: UUID mapping is not one-to-one',
    ],
    tamper: inSong((presentation) => {
      getBaseSlide(presentation, 0, 1).uuid = { string: FIXED_UUID };
    }),
  },
  {
    name: 'generated ID is not a UUID',
    expected: ['uuid: is not a random UUID'],
    tamper: inSong((presentation) => {
      presentation.uuid = { string: 'not-a-uuid' };
    }),
  },
  {
    name: 'generated ID equals the macro UUID',
    expected: ['uuid: reuses the macro UUID'],
    tamper: inSong((presentation) => {
      presentation.uuid = present(
        presentation.cues[0].actions[1].macro?.identification?.parameterUuid,
      );
    }),
  },
  {
    name: 'song reuses the UUIDs of another conversion',
    expected: [
      'arrangements[].uuid: UUID is not fresh',
      'cueGroups[].group.uuid: UUID is not fresh',
      'cues[].actions[].slide.presentation.baseSlide.elements[].element.uuid: UUID is not fresh',
      'cues[].actions[].slide.presentation.baseSlide.uuid: UUID is not fresh',
      'cues[].actions[].uuid: UUID is not fresh',
      'cues[].uuid: UUID is not fresh',
      'uuid: UUID is not fresh',
    ],
    tamper: ({ songFilePath, otherBuildSongFilePath }) =>
      fs.copyFileSync(otherBuildSongFilePath, songFilePath),
  },
  {
    name: 'macro UUID differs',
    expected: [
      'cues[].actions[].macro.identification.parameterUuid.string: is not the configured macro',
      'cues[].actions[].macro.identification.parameterUuid.string: value differs',
    ],
    tamper: inSong(({ cues }) => {
      present(cues[0].actions[1].macro?.identification).parameterUuid = {
        string: FIXED_UUID,
      };
    }),
  },
  {
    name: 'one RTF byte differs',
    expected: [
      'cues[].actions[].slide.presentation.baseSlide.elements[].element.text.rtfData: bytes differ',
    ],
    tamper: inSong((presentation) => {
      const text = getRtfText(presentation);
      text.rtfData = Buffer.from(text.rtfData);
      text.rtfData[text.rtfData.length - 1] ^= 1;
    }),
  },
  {
    name: 'CCLI year differs',
    expected: ['ccli.copyrightYear: value differs'],
    tamper: inSong(({ ccli }) => {
      present(ccli).copyrightYear += 1;
    }),
  },
  {
    name: 'file holds a field the decoder does not know',
    expected: ['presentation: re-encoding changes the bytes'],
    tamper: ({ songFilePath }) =>
      fs.appendFileSync(songFilePath, UNKNOWN_FIELD),
  },
  {
    name: 'one song file is missing',
    expected: ['files: missing'],
    tamper: ({ songFilePath }) => fs.rmSync(songFilePath),
  },
  {
    name: 'one song file is unexpected',
    expected: ['files: unexpected'],
    tamper: ({ songFilePath }) =>
      fs.copyFileSync(songFilePath, `${songFilePath}.extra.pro`),
  },
  {
    name: 'one manifest row is missing',
    expected: ['manifest.inventory: length differs'],
    tamper: inManifest(({ inventory }) => inventory.pop()),
  },
  {
    name: 'one manifest hash differs',
    expected: ['manifest.inventory[].contentHash: value differs'],
    tamper: inManifest(({ inventory }) => {
      inventory[0].contentHash += '0';
    }),
  },
  {
    name: 'manifest rows are out of order',
    expected: [
      'manifest.inventory[].contentHash: value differs',
      'manifest.inventory[].fileName: value differs',
      'manifest.inventory[].id: value differs',
    ],
    tamper: inManifest(({ inventory }) => inventory.reverse()),
  },
  {
    name: 'manifest has an unexpected property',
    expected: ['manifest.<unknown>: is unexpected'],
    tamper: inManifest((manifest) => {
      manifest.unexpectedProperty = true;
    }),
  },
  {
    name: 'manifest timestamp differs from its folder',
    expected: ['manifest.updatedOn: value differs'],
    tamper: inManifest((manifest) => {
      manifest.updatedOn = '2000-01-01-00:00:00';
    }),
  },
];
