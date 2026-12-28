import { parse } from 'path';
import { toNormalizedOutputFileName } from '../converterService.js';
import { getCharWithMarkup } from '../core.js';
import { getMatchingGroup } from '../proPresenterMatchingGroupDeriver.js';
import { getMatchingSubGroupLabel } from '../proPresenterMatchingSubGroupLabelDeriver.js';
import type { ReleasableSong } from '../types.js';
import {
  assertInput,
  toExactObject,
  toMatchingString,
  toNonEmptyArray,
  toSingleLine,
} from './validation.js';

const BUNDLE_VERSION = 1;

// A verse is always numbered. The first section of any other kind is written
// without its number, unless it is split into parts: `c`, `c2`, `c1.1`.
const SECTION_CODE =
  /^(?:v[1-9]\d*(?:\.[1-9]\d*)?|[pcbs](?:[2-9]|[1-9]\d+)?|[pcbs][1-9]\d*\.[1-9]\d*|e)$/;

// A short UUID, but not one repeated character.
const SONG_ID = /^(?!(.)\1+$)[1-9A-HJ-NP-Za-km-z]{22}$/;
const CONTENT_HASH = /^(?!0+$)[0-9a-f]{6}$/;

// Separators of every system, because the files also reach other computers.
const FILE_NAME = /^(?![.\s])[^/\\:\p{C}\p{Zl}\p{Zp}]*[^/\\:\p{C}\s]\.txt$/u;
const MAX_FILE_NAME_BYTES = 255;

// The RTF template declares Windows-1252, so other characters than ASCII must
// be escaped, and the converter escapes only these.
const ESCAPED_CHARACTERS = 'ÂâĂăÎîȘșȚț”„’‘';
const UNSUPPORTED_TEXT = new RegExp(
  [
    `[^\\n -~${ESCAPED_CHARACTERS}]`,
    // The digit would become part of the escape before it.
    `[${ESCAPED_CHARACTERS}]\\d`,
    // The converter inserts these as they are, as RTF commands or as
    // replacement patterns.
    '[\\\\{}]',
    "\\$[$&`']",
  ].join('|'),
  'u',
);

const toSectionCode = (value: unknown, path: string) =>
  toMatchingString(
    value,
    path,
    SECTION_CODE,
    'a section code such as v1, v1.2, c, c2, c1.1 or e',
  );

const toSectionText = (value: unknown, path: string) => {
  assertInput(
    typeof value === 'string' &&
      value !== '' &&
      value === value.trim() &&
      !UNSUPPORTED_TEXT.test(value),
    path,
    'must be text without surrounding whitespace that the RTF template supports',
  );
  return value;
};

const toFileName = (value: unknown, path: string) => {
  const description = `a visible .txt file name without a path, up to ${MAX_FILE_NAME_BYTES} bytes`;
  const fileName = toMatchingString(value, path, FILE_NAME, description);

  assertInput(
    Buffer.byteLength(fileName) <= MAX_FILE_NAME_BYTES,
    path,
    `must be ${description}`,
  );
  return fileName;
};

const assertUniqueAt = (
  values: string[],
  toPath: (index: number) => string,
  requirement: string,
) => {
  const seen = new Set<string>();

  values.forEach((value, index) => {
    assertInput(!seen.has(value), toPath(index), requirement);
    seen.add(value);
  });
};

const toSong = (value: unknown, path: string): ReleasableSong => {
  const song = toExactObject(value, path, [
    'fileName',
    'id',
    'contentHash',
    'title',
    'sections',
    'sequence',
  ]);
  const sections = toNonEmptyArray(song.sections, `${path}.sections`).map(
    (entry, index) => {
      const sectionPath = `${path}.sections[${index}]`;
      const section = toExactObject(entry, sectionPath, ['id', 'text']);

      return {
        id: toSectionCode(section.id, `${sectionPath}.id`),
        text: toSectionText(section.text, `${sectionPath}.text`),
      };
    },
  );
  const sequence = toNonEmptyArray(song.sequence, `${path}.sequence`).map(
    (id, index) => toSectionCode(id, `${path}.sequence[${index}]`),
  );
  const sectionIds = sections.map(({ id }) => id);
  const toSectionPath = (index: number) => `${path}.sections[${index}].id`;

  assertUniqueAt(sectionIds, toSectionPath, 'must be unique');
  sequence.forEach((id, index) =>
    assertInput(
      sectionIds.includes(id),
      `${path}.sequence[${index}]`,
      'must name a section of the song',
    ),
  );
  sectionIds.forEach((id, index) =>
    assertInput(
      sequence.includes(id),
      toSectionPath(index),
      'must appear in the sequence',
    ),
  );

  return {
    fileName: toFileName(song.fileName, `${path}.fileName`),
    song: {
      id: toMatchingString(
        song.id,
        `${path}.id`,
        SONG_ID,
        'a short UUID of 22 Base58 characters',
      ),
      contentHash: toMatchingString(
        song.contentHash,
        `${path}.contentHash`,
        CONTENT_HASH,
        'a hash of 6 lowercase hexadecimal digits',
      ),
      title: toSingleLine(song.title, `${path}.title`),
      sequence: sequence.map(getCharWithMarkup),
      verses: sections.map(({ id, text }) => ({
        sectionIdentifier: getCharWithMarkup(id),
        sectionGroup: getMatchingGroup(id),
        subSectionLabel: getMatchingSubGroupLabel(id, sequence),
        content: text,
      })),
    },
  };
};

/** Validates a whole bundle and returns its songs in their given order. */
export const parseSongBundle = (value: unknown): ReleasableSong[] => {
  const bundle = toExactObject(value, 'The bundle', ['version', 'songs']);

  assertInput(
    bundle.version === BUNDLE_VERSION,
    'version',
    `must be ${BUNDLE_VERSION}`,
  );
  const songs = toNonEmptyArray(bundle.songs, 'songs').map((song, index) =>
    toSong(song, `songs[${index}]`),
  );

  assertUniqueAt(
    songs.map(({ song }) => song.id),
    (index) => `songs[${index}].id`,
    'must be unique',
  );
  // The presentation computers compare both the `.pro` name and the name without
  // it, and their lower case can differ, as for a Greek final sigma.
  [
    toNormalizedOutputFileName,
    (fileName: string) => parse(fileName).name.normalize('NFC').toLowerCase(),
  ].forEach((toComparedName) =>
    assertUniqueAt(
      songs.map(({ fileName }) => toComparedName(fileName)),
      (index) => `songs[${index}].fileName`,
      'must give a different output name, ignoring case and Unicode composition',
    ),
  );

  return songs;
};
