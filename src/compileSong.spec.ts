import { jest } from '@jest/globals';
import * as migrator from '../index.js';
import { checkPresentationUuids } from '../corpus-oracle/comparePresentations.js';
import {
  createSongFileContent,
  deploymentConfigFixture,
} from '../mocks/deployment.js';
import { Presentation } from '../proto/presentation.js';
import { compileSong } from './compileSong.js';
import { convertSongToProPresenter7 } from './proPresenter7SongConverter.js';
import { parseSong } from './songsParser.js';
import type { Song } from './types.js';

const ANY_SONG = parseSong(createSongFileContent('ANY_ID', 'ANY_HASH'));
const SONG_WITH_REPEATED_CHORUS: Song = {
  ...ANY_SONG,
  sequence: ['[c]', '[v1]', '[c]'],
};
const IO_MODULES = ['fs', 'fs/promises', 'http', 'https', 'net'].flatMap(
  (name) => [name, `node:${name}`],
);

// A method that needs its receiver, like that of a class instance.
const createSequentialUuids = () => ({
  count: 0,
  createUuid() {
    this.count += 1;
    return `UUID_${this.count}`;
  },
});

const getSlideUuids = (presentation: Presentation) =>
  presentation.cues.map(({ actions }) =>
    actions.map(({ uuid, slide }) => ({
      action: uuid?.string,
      slide: slide?.presentation?.baseSlide?.uuid?.string,
      elements: slide?.presentation?.baseSlide?.elements.map(
        ({ element }) => element?.uuid?.string,
      ),
    })),
  );

const getRtf = (presentation: Presentation, cueIndex: number) =>
  Buffer.from(
    presentation.cues[cueIndex].actions[0].slide?.presentation?.baseSlide
      ?.elements[0].element?.text?.rtfData as Uint8Array,
  ).toString();

describe('compileSong', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('is exported by the package next to the existing converter', () => {
    expect(migrator.compileSong).toBe(compileSong);
    expect(migrator.convertSongToProPresenter7).toBe(
      convertSongToProPresenter7,
    );
  });

  it('returns the encoded bytes of the converted presentation', () => {
    const bytes = compileSong(
      ANY_SONG,
      deploymentConfigFixture,
      createSequentialUuids(),
    );

    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).toEqual(
      Presentation.encode(
        convertSongToProPresenter7(
          ANY_SONG,
          deploymentConfigFixture,
          createSequentialUuids(),
        ),
      ).finish(),
    );
  });

  it('builds a deterministic graph from the injected UUIDs', () => {
    const presentation = Presentation.decode(
      compileSong(
        SONG_WITH_REPEATED_CHORUS,
        deploymentConfigFixture,
        createSequentialUuids(),
      ),
    );
    const [arrangement] = presentation.arrangements;

    expect(presentation.uuid?.string).toBe('UUID_1');
    expect(presentation.cues.map(({ uuid }) => uuid?.string)).toEqual([
      'UUID_13',
      'UUID_2',
      'UUID_7',
    ]);
    expect(getSlideUuids(presentation)).toEqual([
      [
        { action: 'UUID_16', slide: 'UUID_15', elements: ['UUID_14'] },
        { action: 'UUID_18', slide: 'UUID_15', elements: ['UUID_14'] },
      ],
      [{ action: 'UUID_5', slide: 'UUID_4', elements: ['UUID_3'] }],
      [{ action: 'UUID_10', slide: 'UUID_9', elements: ['UUID_8'] }],
    ]);
    expect(
      presentation.cueGroups.map(({ group, cueIdentifiers }) => ({
        name: group?.name,
        uuid: group?.uuid?.string,
        cues: cueIdentifiers.map(({ string }) => string),
      })),
    ).toEqual([
      { name: 'Blank', uuid: 'UUID_17', cues: ['UUID_13'] },
      { name: 'Verse 1', uuid: 'UUID_6', cues: ['UUID_2'] },
      { name: 'Chorus', uuid: 'UUID_11', cues: ['UUID_7'] },
    ]);
    expect(arrangement.uuid?.string).toBe('UUID_12');
    expect(presentation.selectedArrangement?.string).toBe('UUID_12');
    expect(arrangement.groupIdentifiers.map(({ string }) => string)).toEqual([
      'UUID_17',
      'UUID_11',
      'UUID_6',
      'UUID_11',
    ]);
    expect(presentation.cues[0].actions[1].macro?.identification).toMatchObject(
      {
        parameterName: 'ANY_REF_MACRO_NAME',
        parameterUuid: { string: 'ANY_REF_MACRO_ID' },
      },
    );
  });

  it('writes the exact RTF bytes of each slide', () => {
    const [verse, chorus] = ANY_SONG.verses;
    const presentation = Presentation.decode(
      compileSong(
        {
          ...ANY_SONG,
          verses: [{ ...verse, content: ' Și mă ț\n\n„Da”  \n' }, chorus],
        },
        deploymentConfigFixture,
      ),
    );
    const rtfOfEmptySlide = getRtf(presentation, 0);

    expect(rtfOfEmptySlide).toMatch(/\\f0\\b\\fs120 \\cf2 \\cb3 \}\n$/);
    expect(getRtf(presentation, 1)).toBe(
      rtfOfEmptySlide.replace(
        /\}\n$/,
        () =>
          ' \\uc0\\u536i m\\uc0\\u259  \\uc0\\u539\\\n\\\n' +
          '\\uc0\\u8222Da\\uc0\\u8221   \\\n}\n',
      ),
    );
  });

  it('generates fresh UUIDs by default for repeated, edited and other songs', () => {
    const [verse, chorus] = ANY_SONG.verses;
    const editedSong: Song = {
      ...ANY_SONG,
      verses: [verse, { ...chorus, content: 'Edited chorus' }],
    };
    const otherSong = parseSong(
      createSongFileContent('OTHER_ID', 'OTHER_HASH'),
    );
    const usedUuids = new Set<string>();
    const mismatches = new Map<string, number>();
    const newUuidCounts = [ANY_SONG, ANY_SONG, editedSong, otherSong].map(
      (song) => {
        const countBefore = usedUuids.size;

        checkPresentationUuids(
          Presentation.decode(compileSong(song, deploymentConfigFixture)),
          deploymentConfigFixture.refMacroId,
          usedUuids,
          mismatches,
        );
        return usedUuids.size - countBefore;
      },
    );

    expect([...mismatches]).toEqual([]);
    expect(newUuidCounts).toEqual([18, 18, 18, 18]);
  });

  it('does not depend on the clock', () => {
    const [before, after] = ['2001-01-01', '2042-12-31'].map((date) => {
      jest.useFakeTimers({ now: new Date(date) });

      return compileSong(
        ANY_SONG,
        deploymentConfigFixture,
        createSequentialUuids(),
      );
    });

    expect(after).toEqual(before);
  });

  it.each([
    { environment: 'an empty', env: {} },
    {
      environment: 'a populated',
      env: { NODE_ENV: 'production', TZ: 'Pacific/Auckland', LANG: 'ro_RO' },
    },
  ])(
    'loads and runs without IO modules in $environment environment',
    async ({ env }) => {
      const originalEnv = process.env;
      const mismatches = new Map<string, number>();
      const expected = compileSong(
        ANY_SONG,
        deploymentConfigFixture,
        createSequentialUuids(),
      );

      try {
        process.env = env as NodeJS.ProcessEnv;
        await jest.isolateModulesAsync(async () => {
          // The sources use `import`, but protobufjs uses `require`.
          IO_MODULES.forEach((name) => {
            const refuseToLoad = () => {
              throw new Error(`The compiler must not load "${name}".`);
            };
            jest.doMock(name, refuseToLoad);
            jest.unstable_mockModule(name, refuseToLoad);
          });
          const isolated = await import('./compileSong.js');

          expect(isolated.compileSong).not.toBe(compileSong);
          expect(
            isolated.compileSong(
              ANY_SONG,
              deploymentConfigFixture,
              createSequentialUuids(),
            ),
          ).toEqual(expected);
          checkPresentationUuids(
            Presentation.decode(
              isolated.compileSong(ANY_SONG, deploymentConfigFixture),
            ),
            deploymentConfigFixture.refMacroId,
            new Set(),
            mismatches,
          );
        });
      } finally {
        IO_MODULES.forEach((name) => {
          jest.dontMock(name);
          jest.unstable_unmockModule(name);
        });
        process.env = originalEnv;
      }

      expect([...mismatches]).toEqual([]);
    },
  );
});
