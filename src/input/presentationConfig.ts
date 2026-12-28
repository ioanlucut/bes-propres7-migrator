import { Font } from '../../proto/font.js';
import { Presentation_CCLI } from '../../proto/presentation.js';
import type { Config } from '../proPresenter7SongConverter.js';
import {
  assertInput,
  toExactObject,
  toIntegerBetween,
  toMatchingString,
  toSingleLine,
} from './validation.js';

const CONFIG_VERSION = 1;
const CURRENT_YEAR = 'current';
const YEAR_TOKEN = '{year}';
const MIN_YEAR = 1000;
const MAX_YEAR = 9999;
const MAX_UINT32 = 2 ** 32 - 1;
const MAX_FONT_SIZE = 1000;
const MAX_SLIDE_PIXELS = 16_384;
const NON_NIL_UUID =
  /^(?![0-]+$)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toYear = (value: unknown, path: string, currentYear: number) => {
  if (value === CURRENT_YEAR) {
    return currentYear;
  }
  assertInput(
    Number.isInteger(value) &&
      Number(value) >= MIN_YEAR &&
      Number(value) <= MAX_YEAR,
    path,
    `must be a year from ${MIN_YEAR} to ${MAX_YEAR} or "${CURRENT_YEAR}"`,
  );
  return Number(value);
};

const toTextWithYear = (value: unknown, path: string, year: number) => {
  const text = toSingleLine(value, path);

  assertInput(
    !/[{}]/.test(text.replaceAll(YEAR_TOKEN, '')),
    path,
    `must use no other braces than ${YEAR_TOKEN}`,
  );
  return text.replaceAll(YEAR_TOKEN, String(year));
};

const toFont = (value: unknown) => {
  const path = 'fontConfig';
  const font = toExactObject(value, path, [
    'name',
    'size',
    'bold',
    'family',
    'face',
  ]);
  const { size, bold } = font;

  assertInput(
    typeof size === 'number' && size > 0 && size <= MAX_FONT_SIZE,
    `${path}.size`,
    `must be a number above 0, up to ${MAX_FONT_SIZE}`,
  );
  assertInput(
    typeof bold === 'boolean',
    `${path}.bold`,
    'must be true or false',
  );
  return Font.create({
    name: toSingleLine(font.name, `${path}.name`),
    size,
    bold,
    family: toSingleLine(font.family, `${path}.family`),
    face: toSingleLine(font.face, `${path}.face`),
  });
};

/** Validates a presentation config and resolves its year. */
export const parsePresentationConfig = (
  value: unknown,
  currentYear: number,
): Config => {
  const config = toExactObject(value, 'The config', [
    'version',
    'arrangementName',
    'ccliSettings',
    'fontConfig',
    'graphicSize',
    'presentationCategory',
    'refMacroId',
    'refMacroName',
  ]);

  assertInput(
    config.version === CONFIG_VERSION,
    'version',
    `must be ${CONFIG_VERSION}`,
  );
  const ccli = toExactObject(config.ccliSettings, 'ccliSettings', [
    'publisher',
    'author',
    'copyrightYear',
    'album',
    'songNumber',
  ]);
  const graphicSize = toExactObject(config.graphicSize, 'graphicSize', [
    'width',
    'height',
  ]);
  const year = toYear(
    ccli.copyrightYear,
    'ccliSettings.copyrightYear',
    currentYear,
  );

  return {
    arrangementName: toSingleLine(config.arrangementName, 'arrangementName'),
    ccliSettings: Presentation_CCLI.create({
      publisher: toSingleLine(ccli.publisher, 'ccliSettings.publisher'),
      author: toSingleLine(ccli.author, 'ccliSettings.author'),
      copyrightYear: year,
      album: toTextWithYear(ccli.album, 'ccliSettings.album', year),
      songNumber: toIntegerBetween(
        ccli.songNumber,
        'ccliSettings.songNumber',
        0,
        MAX_UINT32,
      ),
    }),
    fontConfig: toFont(config.fontConfig),
    graphicSize: {
      width: toIntegerBetween(
        graphicSize.width,
        'graphicSize.width',
        1,
        MAX_SLIDE_PIXELS,
      ),
      height: toIntegerBetween(
        graphicSize.height,
        'graphicSize.height',
        1,
        MAX_SLIDE_PIXELS,
      ),
    },
    presentationCategory: toTextWithYear(
      config.presentationCategory,
      'presentationCategory',
      year,
    ),
    refMacroId: toMatchingString(
      config.refMacroId,
      'refMacroId',
      NON_NIL_UUID,
      'the UUID of a macro',
    ),
    refMacroName: toSingleLine(config.refMacroName, 'refMacroName'),
  };
};
