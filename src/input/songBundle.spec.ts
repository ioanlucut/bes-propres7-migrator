import {
  type JsonBundle,
  readExampleBundle,
} from '../../mocks/exampleChurch.js';
import { parseSong } from '../songsParser.js';
import { convertToRtf } from '../txtToRtfConverter.js';
import { parseSongBundle } from './songBundle.js';

const PRIVATE_VALUE = 'PRIVATE_VALUE';

const parseEdited = (edit: (bundle: JsonBundle) => void) => {
  const bundle = readExampleBundle();
  edit(bundle);
  return parseSongBundle(bundle);
};

const withSectionId = (id: unknown) => (bundle: JsonBundle) => {
  bundle.songs[0].sections = [{ id, text: 'Any text' }];
  bundle.songs[0].sequence = [id];
};

describe('parseSongBundle', () => {
  it('returns songs that a release accepts', () => {
    expect(parseSongBundle(readExampleBundle())).toEqual([
      {
        fileName: 'Lantern on the Water.txt',
        song: {
          id: 'ExampLeSongLantern1111',
          contentHash: '0a1b2c',
          title: 'Lantern on the Water',
          sequence: [
            '[v1.1]',
            '[v1.2]',
            '[c]',
            '[v1.1]',
            '[v1.2]',
            '[c]',
            '[e]',
          ],
          verses: [
            {
              sectionIdentifier: '[c]',
              sectionGroup: 'Chorus',
              subSectionLabel: '',
              content: 'Shine, little lantern,\nshine on the bay.',
            },
            {
              sectionIdentifier: '[v1.1]',
              sectionGroup: 'Verse 1',
              subSectionLabel: '1/2',
              content: 'Small boats are waiting',
            },
            {
              sectionIdentifier: '[v1.2]',
              sectionGroup: 'Verse 1',
              subSectionLabel: '2/2',
              content: 'for the turn of the tide.',
            },
            {
              sectionIdentifier: '[e]',
              sectionGroup: 'Ending',
              subSectionLabel: '',
              content: 'Morning is here.',
            },
          ],
        },
      },
      expect.objectContaining({ fileName: 'Bells over the Harbor.txt' }),
    ]);
  });

  it('returns the same songs as the text parser', () => {
    const bundle = readExampleBundle();
    const songsFromText = bundle.songs.map(
      ({ id, contentHash, title, sections, sequence }) =>
        parseSong(
          [
            `[title]\n${title} {id: {${id}}, contentHash: {${contentHash}}}`,
            `[sequence]\n${sequence.join(',')}`,
            ...sections.map((section) => `[${section.id}]\n${section.text}`),
          ].join('\n\n'),
        ),
    );

    expect(parseSongBundle(bundle).map(({ song }) => song)).toEqual(
      songsFromText,
    );
  });

  it('accepts songs that share a content hash', () => {
    const songs = parseEdited(({ songs: [first, second] }) => {
      second.contentHash = first.contentHash;
    });

    expect(songs).toHaveLength(2);
  });

  it.each([
    ['v1', 'Verse 1', ''],
    ['v44', 'Verse 44', ''],
    ['v1.1', 'Verse 1', '1/1'],
    ['p', 'Prechorus', ''],
    ['c', 'Chorus', ''],
    ['c2', 'Chorus 2', ''],
    ['c10', 'Chorus 10', ''],
    ['c1.1', 'Chorus 1', '1/1'],
    ['b', 'Bridge', ''],
    ['b1.1', 'Bridge 1', '1/1'],
    ['s', 'Recital', ''],
    ['s2', 'Recital 2', ''],
    ['e', 'Ending', ''],
  ])('maps section %s to "%s"', (id, sectionGroup, subSectionLabel) => {
    const [{ song }] = parseEdited(withSectionId(id));

    expect(song.verses).toEqual([
      expect.objectContaining({ sectionGroup, subSectionLabel }),
    ]);
  });

  it.each([
    'v',
    'v0',
    'v01',
    'v1.',
    'v1.0',
    'v1.01',
    'v1.2.3',
    'c0',
    'c1',
    'p1',
    'b1',
    's1',
    'c.2',
    'c2.',
    'C',
    'V1',
    'e1',
    'e2',
    'ew',
    'xe',
    'xv1',
    'v1x',
    ' v1',
    'v1 ',
    'v1\n',
    '[v1]',
    'x',
    '',
    '__proto__',
    1,
    null,
    ['v1'],
  ])('rejects %j as a section', (id) => {
    expect(() => parseEdited(withSectionId(id))).toThrow(
      'songs[0].sections[0].id must be a section code',
    );
    expect(() =>
      parseEdited(({ songs }) => {
        songs[0].sequence.push(id);
      }),
    ).toThrow('songs[0].sequence[7] must be a section code');
  });

  it.each([
    'Song.pro',
    'Song',
    'Song.TXT',
    'Song.txt ',
    'Song.txt.bak',
    '.txt',
    ' .txt',
    ' Song.txt',
    'Song .txt',
    '.Song.txt',
    '..txt',
    '..',
    '../Song.txt',
    '..\\Song.txt',
    '/Song.txt',
    'nested/Song.txt',
    'nested\\Song.txt',
    'C:Song.txt',
    'Song\0.txt',
    'Song\n.txt',
    'Song\u202e.txt',
    'Song\ud800.txt',
    `${'a'.repeat(252)}.txt`,
    `${'ș'.repeat(126)}.txt`,
    '',
    null,
  ])('rejects %j as a file name', (fileName) => {
    expect(() =>
      parseEdited(({ songs }) => {
        songs[1].fileName = fileName;
      }),
    ).toThrow('songs[1].fileName must be');
  });

  it.each(['A. B & C (live) - D.txt', 'Cântec în zori.txt', 'Song.v2.txt'])(
    'accepts %j as a file name',
    (fileName) => {
      const [song] = parseEdited(({ songs }) => {
        songs[0].fileName = fileName;
      });

      expect(song.fileName).toBe(fileName);
    },
  );

  it.each([
    ['repeated', 'Harbor.txt', 'Harbor.txt'],
    ['different in case', 'Harbor.txt', 'harbor.txt'],
    ['different in composition', 'C\u00e2ntec.txt', 'Ca\u0302ntec.txt'],
  ])('rejects file names that are %s', (_case, first, second) => {
    expect(() =>
      parseEdited(({ songs }) => {
        songs[0].fileName = first;
        songs[1].fileName = second;
      }),
    ).toThrow('songs[1].fileName must give a different output name');
  });

  // The presentation Mac compares names without `.pro`, and a sigma has another
  // lower case at the end of a word than before `.pro`.
  it.each([
    ['without the extension', 'ΟΣ.txt', 'ος.txt'],
    ['with the extension', 'ΟΣ.txt', 'οσ.txt'],
  ])('rejects names that collide only %s', (_case, first, second) => {
    expect(() =>
      parseEdited(({ songs }) => {
        songs[0].fileName = first;
        songs[1].fileName = second;
      }),
    ).toThrow('songs[1].fileName must give a different');
  });

  it.each<[string, (bundle: JsonBundle) => void, string]>([
    ['another version', (b) => (b.version = 2), 'version must be 1'],
    ['a version string', (b) => (b.version = '1'), 'version must be 1'],
    ['an unknown field', (b) => (b.extra = 1), 'The bundle must have exactly'],
    [
      'an unknown `__proto__` field',
      (b) =>
        Object.defineProperty(b, '__proto__', { value: {}, enumerable: true }),
      'The bundle must have exactly',
    ],
    [
      'no version',
      (b) => Reflect.deleteProperty(b, 'version'),
      'The bundle must have exactly',
    ],
    ['no songs', (b) => (b.songs = []), 'songs must be a non-empty array'],
    [
      'songs that are no array',
      (b) => Object.assign(b, { songs: {} }),
      'songs must be a non-empty array',
    ],
    [
      'a song that is no object',
      (b) => Object.assign(b, { songs: [null] }),
      'songs[0] must have exactly',
    ],
    [
      'an unknown song field',
      (b) => (b.songs[0].composer = 'Any'),
      'songs[0] must have exactly',
    ],
    [
      'a missing song field',
      (b) => Reflect.deleteProperty(b.songs[1], 'contentHash'),
      'songs[1] must have exactly',
    ],
    [
      'an unknown section field',
      (b) => (b.songs[0].sections[1].label = 'Any'),
      'songs[0].sections[1] must have exactly',
    ],
    [
      'no sections',
      (b) => (b.songs[0].sections = []),
      'songs[0].sections must be a non-empty array',
    ],
    [
      'an empty sequence',
      (b) => (b.songs[0].sequence = []),
      'songs[0].sequence must be a non-empty array',
    ],
    [
      'a repeated section',
      (b) => b.songs[0].sections.push({ id: 'c', text: 'Any' }),
      'songs[0].sections[4].id must be unique',
    ],
    [
      'a sequence entry without a section',
      (b) => b.songs[0].sequence.push('v2'),
      'songs[0].sequence[7] must name a section',
    ],
    [
      'a section outside the sequence',
      (b) => b.songs[0].sections.push({ id: 'v2', text: 'Any' }),
      'songs[0].sections[4].id must appear in the sequence',
    ],
    [
      'songs that share an ID',
      (b) => (b.songs[1].id = b.songs[0].id),
      'songs[1].id must be unique',
    ],
  ])('rejects %s', (_case, edit, message) => {
    expect(() => parseEdited(edit)).toThrow(message);
  });

  it.each<[string, unknown[]]>([
    [
      'id',
      [
        '',
        null,
        22,
        'customId',
        '{ExampLeSongLantern1111}',
        'ExampLeSongLantern111',
        'ExampLeSongLantern11111',
        'ExampleSongLantern1111',
        'ExampLeSongLantern111\n',
        '1111111111111111111111',
      ],
    ],
    [
      'contentHash',
      ['', null, 123456, '#0a1b2c', '0A1B2C', '0a1b2', '0a1b2c3', '000000'],
    ],
    ['title', ['', ' ', null, 7, ' Any', 'Any ', 'Any\nother', 'Any\ud800']],
  ])('rejects an invalid %s', (field, values) => {
    values.forEach((value) => {
      expect(() =>
        parseEdited(({ songs }) => {
          songs[1][field] = value;
        }),
      ).toThrow(`songs[1].${field} must be`);
    });
  });

  it.each([
    '',
    ' \n',
    ' Any',
    'Any\n',
    null,
    ['Any'],
    'Any\r\nother',
    'Any\tother',
    'Any\0',
    'Any\u2028other',
    'Any\ud800',
    'Any \\par',
    'Any {group',
    'Any group}',
    'Any $& value',
  ])('rejects %j as section text', (text) => {
    expect(() =>
      parseEdited(({ songs }) => {
        songs[0].sections[2].text = text;
      }),
    ).toThrow('songs[0].sections[2].text must be');
  });

  describe('slide text', () => {
    const PRINTABLE_ASCII = Array.from({ length: 95 }, (_, index) =>
      String.fromCharCode(32 + index),
    )
      .filter((character) => !'\\{}'.includes(character))
      .join('')
      .trim();

    const parseText = (text: string) =>
      parseEdited(({ songs }) => {
        songs[0].sections[0].text = text;
      })[0].song.verses[0].content;

    const getRtfBody = (text: string) =>
      convertToRtf(text).split('\\cb3 ')[1].replace(/}\n$/, '');

    it.each([
      ['Â', '\\uc0\\u194'],
      ['â', '\\uc0\\u226'],
      ['Ă', '\\uc0\\u258'],
      ['ă', '\\uc0\\u259'],
      ['Î', '\\uc0\\u206'],
      ['î', '\\uc0\\u238'],
      ['Ș', '\\uc0\\u536'],
      ['ș', '\\uc0\\u537'],
      ['Ț', '\\uc0\\u538'],
      ['ț', '\\uc0\\u539'],
      ['”', '\\uc0\\u8221'],
      ['„', '\\uc0\\u8222'],
      ['’', '\\uc0\\u8217'],
      ['‘', '\\uc0\\u8216'],
    ])('accepts %s, but not right before a digit', (character, escaped) => {
      const text = `1${character}a${character} 2${character}\n3${character}-${character}`;

      expect(getRtfBody(parseText(text))).toBe(
        `1${escaped}a${escaped}  2${escaped}\\\n3${escaped}-${escaped}`,
      );
      ['0', '9'].forEach((digit) => {
        // The digit would extend the number of the RTF escape.
        expect(getRtfBody(`${character}${digit}`)).toBe(`${escaped}${digit}`);
        expect(() => parseText(`a${character}${digit}`)).toThrow(
          'songs[0].sections[0].text must be',
        );
      });
    });

    it('accepts every other printable ASCII character unchanged', () => {
      expect(getRtfBody(parseText(PRINTABLE_ASCII))).toBe(PRINTABLE_ASCII);
    });

    it.each(['é', 'ş', 'ţ', '“', '–', '…', '\u00a0', 'Ω', '😀', 'a\u0306'])(
      'rejects %j, which the RTF header cannot represent',
      (character) => {
        expect(getRtfBody(character)).toContain(character);
        expect(() => parseText(`Any${character}text`)).toThrow(
          'songs[0].sections[0].text must be',
        );
      },
    );
  });

  it.each([undefined, null, [], 'text', 1])(
    'rejects %j as a bundle',
    (value) => {
      expect(() => parseSongBundle(value)).toThrow(
        'The bundle must have exactly',
      );
    },
  );

  it.each<[string, (bundle: JsonBundle) => void]>([
    ['id', ({ songs }) => (songs[0].id = PRIVATE_VALUE)],
    ['file name', ({ songs }) => (songs[0].fileName = PRIVATE_VALUE)],
    ['field name', ({ songs }) => (songs[0][PRIVATE_VALUE] = 'Any')],
    ['text', ({ songs }) => (songs[0].sections[0].text = `${PRIVATE_VALUE}\0`)],
  ])('names the position but not the value of an invalid %s', (_case, edit) => {
    expect(() => parseEdited(edit)).toThrow(/^songs\[0\](?!.*PRIVATE_VALUE)/s);
  });
});
