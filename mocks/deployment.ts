import type { Font } from '../proto/font.js';
import type { Presentation_CCLI } from '../proto/presentation.js';
import type { Config } from '../src/proPresenter7SongConverter.js';

export const deploymentConfigFixture: Config = {
  arrangementName: 'BES',
  ccliSettings: {
    publisher: 'ANY_PUBLISHER',
    author: 'ANY_AUTHOR',
    copyrightYear: 2023,
    album: 'ANY_ALBUM',
    songNumber: 0,
  } as Presentation_CCLI,
  fontConfig: { name: 'ANY_FONT', size: 58 } as Font,
  graphicSize: { width: 1920, height: 1080 },
  presentationCategory: 'ANY_CATEGORY',
  refMacroId: 'ANY_REF_MACRO_ID',
  refMacroName: 'ANY_REF_MACRO_NAME',
};

export const createSongFileContent = (
  id: string,
  contentHash: string,
  chorus = `Chorus of ${id}`,
) => `[title]
Song ${id} {id: {${id}}, contentHash: {${contentHash}}}

[sequence]
v1,c

[v1]
Verse of ${id}

[c]
${chorus}`;
