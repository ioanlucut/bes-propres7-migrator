import { convertSongToProPresenter7 } from './proPresenter7SongConverter.js';
import { SequenceChar, Song, SongSection } from './types.js';
import { getMatchingGroup } from './proPresenterMatchingGroupDeriver.js';
import { Presentation_CCLI } from '../proto/presentation.js';
import { parseSong } from './songsParser.js';
import { SONG_WITH_SUBSECTIONS_MOCK_FILE_CONTENT } from '../mocks/index.js';
import { Font } from '../proto/font.js';

let uuidIndex = 1;
const SEQUENTIAL_UUIDS = { createUuid: () => `RANDOM_UUID_${uuidIndex++}` };

const ANY_CONFIG = {
  arrangementName: 'BES',
  ccliSettings: {
    publisher: 'ANY_PUBLISHER',
    author: 'ANY_AUTHOR',
    copyrightYear: 2023,
    album: `Biserica Emanuel Sibiu 2023`,
    songNumber: 0,
  } as Presentation_CCLI,
  fontConfig: {
    name: 'CMGSans-BoldCnCAPS',
    size: 58,
    family: 'CMG Sans Cn CAPS',
    bold: true,
  } as Font,
  graphicSize: {
    width: 1920,
    height: 1080,
  },
  presentationCategory: `Worship Songs ~ BES 2023`,
  refMacroId: 'ANY_REF_MACRO_ID',
  refMacroName: 'ANY_REF_MACRO_NAME',
};

describe('proPresenter7SongConverter', () => {
  describe('Basic song (no subsection)', () => {
    const ANY_SONG = {
      sequence: [
        `${SongSection.BRIDGE()}`,
        `${SongSection.BRIDGE(2)}`,
        `${SongSection.CHORUS()}`,
        `${SongSection.CHORUS(2)}`,
        `${SongSection.ENDING}`,
        `${SongSection.PRECHORUS()}`,
        `${SongSection.PRECHORUS(2)}`,
        `${SongSection.VERSE(1)}`,
        `${SongSection.CHORUS()}`,
        `${SongSection.VERSE(2)}`,
        `${SongSection.CHORUS()}`,
        `${SongSection.VERSE(3)}`,
        `${SongSection.CHORUS()}`,
        `${SongSection.VERSE(4)}`,
        `${SongSection.CHORUS()}`,
        `${SongSection.VERSE(5)}`,
        `${SongSection.CHORUS()}`,
        `${SongSection.VERSE(6)}`,
        `${SongSection.VERSE(7)}`,
        `${SongSection.VERSE(8)}`,
      ],
      title:
        'My custom test song title abcdefghijlmnopqrstuvwxzÎâîăÂȘșĂȚț {Alternative: {The Cause Of Christ}, Author: {Kari Jobe}}',
      verses: [
        {
          content: `Row 1-1
abcdefghijlmnopqrstuvwxzÎâîăÂȘșĂȚț
Row 1-2`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}1`),
          sectionIdentifier: SongSection.VERSE(1),
        },
        {
          content: `Row 2-1
abcdefghijlmnopqrstuvwxzÎâîăÂȘșĂȚț
Row 2-2`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}2`),
          sectionIdentifier: SongSection.VERSE(2),
        },
        {
          content: `Content: ${SongSection.BRIDGE()}`,
          sectionGroup: getMatchingGroup(SequenceChar.BRIDGE),
          sectionIdentifier: SongSection.BRIDGE(),
        },
        {
          content: `Content: ${SongSection.BRIDGE(2)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.BRIDGE}2`),
          sectionIdentifier: SongSection.BRIDGE(2),
        },
        {
          content: `Content: ${SongSection.CHORUS()}`,
          sectionGroup: getMatchingGroup(SequenceChar.CHORUS),
          sectionIdentifier: SongSection.CHORUS(),
        },
        {
          content: `Content: ${SongSection.CHORUS(2)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.CHORUS}2`),
          sectionIdentifier: SongSection.CHORUS(2),
        },
        {
          content: `Content: ${SongSection.ENDING}`,
          sectionGroup: getMatchingGroup(SequenceChar.ENDING),
          sectionIdentifier: SongSection.ENDING,
        },
        {
          content: `Content: ${SongSection.PRECHORUS()}`,
          sectionGroup: getMatchingGroup(SequenceChar.PRECHORUS),
          sectionIdentifier: SongSection.PRECHORUS(),
        },
        {
          content: `Content: ${SongSection.PRECHORUS(2)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.PRECHORUS}2`),
          sectionIdentifier: SongSection.PRECHORUS(2),
        },
        {
          content: `Content: ${SongSection.VERSE(1)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}1`),
          sectionIdentifier: SongSection.VERSE(1),
        },
        {
          content: `Content: ${SongSection.VERSE(2)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}2`),
          sectionIdentifier: SongSection.VERSE(2),
        },
        {
          content: `Content: ${SongSection.VERSE(3)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}3`),
          sectionIdentifier: SongSection.VERSE(3),
        },
        {
          content: `Content: ${SongSection.VERSE(4)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}4`),
          sectionIdentifier: SongSection.VERSE(4),
        },
        {
          content: `Content: ${SongSection.VERSE(5)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}5`),
          sectionIdentifier: SongSection.VERSE(5),
        },
        {
          content: `Content: ${SongSection.VERSE(6)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}6`),
          sectionIdentifier: SongSection.VERSE(6),
        },
        {
          content: `Content: ${SongSection.VERSE(7)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}7`),
          sectionIdentifier: SongSection.VERSE(7),
        },
        {
          content: `Content: ${SongSection.VERSE(8)}`,
          sectionGroup: getMatchingGroup(`${SequenceChar.VERSE}8`),
          sectionIdentifier: SongSection.VERSE(8),
        },
      ],
    } as Song;

    it('should convert to a presentation w/ settings correctly', () => {
      expect(
        convertSongToProPresenter7(ANY_SONG, ANY_CONFIG, SEQUENTIAL_UUIDS),
      ).toMatchSnapshot();
    });

    it('should correctly encode the content to RTF', () => {
      const actual = convertSongToProPresenter7(
        ANY_SONG,
        ANY_CONFIG,
        SEQUENTIAL_UUIDS,
      );

      expect(
        actual?.cues
          .map(
            (cue) =>
              cue.actions[0].slide?.presentation?.baseSlide?.elements[0].element
                ?.text?.rtfData,
          )
          .map((rtfData) => Buffer.from(rtfData as Uint8Array).toString()),
      ).toMatchSnapshot();
    });
  });

  describe('Advanced song (w/ subsection)', () => {
    it('should convert to a presentation w/ settings correctly', () => {
      expect(
        convertSongToProPresenter7(
          parseSong(SONG_WITH_SUBSECTIONS_MOCK_FILE_CONTENT),
          ANY_CONFIG,
          SEQUENTIAL_UUIDS,
        ),
      ).toMatchSnapshot();
    });

    it('should correctly encode the content to RTF', () => {
      const actual = convertSongToProPresenter7(
        parseSong(SONG_WITH_SUBSECTIONS_MOCK_FILE_CONTENT),
        ANY_CONFIG,
        SEQUENTIAL_UUIDS,
      );

      expect(
        actual?.cues
          .map(
            (cue) =>
              cue.actions[0].slide?.presentation?.baseSlide?.elements[0].element
                ?.text?.rtfData,
          )
          .map((rtfData) => Buffer.from(rtfData as Uint8Array).toString()),
      ).toMatchSnapshot();
    });
  });
});
