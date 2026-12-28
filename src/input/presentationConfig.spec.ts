import {
  type JsonConfig,
  readExampleConfig,
} from '../../mocks/exampleChurch.js';
import { parsePresentationConfig } from './presentationConfig.js';

const CURRENT_YEAR = 2031;

const parseEdited = (edit: (config: JsonConfig) => void) => {
  const config = readExampleConfig();
  edit(config);
  return parsePresentationConfig(config, CURRENT_YEAR);
};

describe('parsePresentationConfig', () => {
  it('returns the settings with the current year', () => {
    expect(
      parsePresentationConfig(readExampleConfig(), CURRENT_YEAR),
    ).toMatchObject({
      arrangementName: 'Sunday',
      ccliSettings: {
        publisher: 'Harbor Chapel',
        author: 'Harbor Chapel Music Team',
        copyrightYear: 2031,
        album: 'Harbor Songs 2031',
        songNumber: 0,
        songTitle: '',
      },
      fontConfig: {
        name: 'Helvetica-Bold',
        size: 64,
        bold: true,
        family: 'Helvetica',
        face: 'Bold',
      },
      graphicSize: { width: 1280, height: 720 },
      presentationCategory: 'Harbor Worship 2031',
      refMacroId: '11111111-2222-4333-8444-555555555555',
      refMacroName: 'Start Worship',
    });
  });

  it('uses a fixed year for the token as well', () => {
    expect(
      parseEdited(({ ccliSettings }) => {
        ccliSettings.copyrightYear = 1998;
      }),
    ).toMatchObject({
      ccliSettings: { copyrightYear: 1998, album: 'Harbor Songs 1998' },
      presentationCategory: 'Harbor Worship 1998',
    });
  });

  it('keeps an album and a category without the token', () => {
    expect(
      parseEdited((config) => {
        config.ccliSettings.album = 'Any album';
        config.presentationCategory = 'Any category';
      }),
    ).toMatchObject({
      ccliSettings: { album: 'Any album' },
      presentationCategory: 'Any category',
    });
  });

  it.each<[string, (config: JsonConfig) => void, string]>([
    ['another version', (c) => (c.version = 2), 'version must be 1'],
    [
      'an unknown field',
      (c) => (c.gDriveFolder = 'Any'),
      'The config must have exactly',
    ],
    [
      'a missing field',
      (c) => Reflect.deleteProperty(c, 'refMacroName'),
      'The config must have exactly',
    ],
    [
      'a song title, which every song brings itself',
      (c) => (c.ccliSettings.songTitle = 'Any'),
      'ccliSettings must have exactly',
    ],
    [
      'an unknown font field',
      (c) => (c.fontConfig.weight = 1),
      'fontConfig must have exactly',
    ],
    [
      'a missing size',
      (c) => Object.assign(c, { graphicSize: null }),
      'graphicSize must have exactly',
    ],
    [
      'an unknown token in the album',
      (c) => (c.ccliSettings.album = 'Songs {Year}'),
      'ccliSettings.album must use no other braces than {year}',
    ],
    [
      'an unknown token in the category',
      (c) => (c.presentationCategory = 'Songs {month} {year}'),
      'presentationCategory must use no other braces than {year}',
    ],
  ])('rejects %s', (_case, edit, message) => {
    expect(() => parseEdited(edit)).toThrow(message);
  });

  it.each<[string, unknown[]]>([
    ['arrangementName', ['', ' ', null, 1, ' Any', 'Any\nother']],
    ['ccliSettings.publisher', ['', null]],
    ['ccliSettings.author', ['', null]],
    ['ccliSettings.album', ['', null]],
    [
      'ccliSettings.copyrightYear',
      ['', '2031', 'Current', '{year}', null, 0, 999, 10000, 2031.5],
    ],
    ['ccliSettings.songNumber', [-1, 1.5, 2 ** 32, '0', null]],
    ['fontConfig.name', ['', null]],
    ['fontConfig.size', [0, -1, 1001, '58', null, Infinity, NaN]],
    ['fontConfig.bold', ['true', 1, null]],
    ['fontConfig.family', ['', null]],
    ['fontConfig.face', ['', null]],
    ['graphicSize.width', [0, -1, 16385, 1.5, '1920', null]],
    ['graphicSize.height', [0, -1, 16385, 1.5, '1080', null]],
    ['presentationCategory', ['', null]],
    [
      'refMacroId',
      [
        '',
        null,
        'ANY_MACRO',
        '11111111-2222-4333-8444-55555555555',
        '00000000-0000-0000-0000-000000000000',
      ],
    ],
    ['refMacroName', ['', null]],
  ])('rejects an invalid %s', (field, values) => {
    const [name, parent] = field.split('.').reverse();

    values.forEach((value) => {
      expect(() =>
        parseEdited((config) => {
          Object.assign(parent ? (config[parent] as object) : config, {
            [name]: value,
          });
        }),
      ).toThrow(`${field} must be`);
    });
  });
});
