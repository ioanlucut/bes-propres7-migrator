import lodash from 'lodash';
import { Song, SongMeta, SongSection, Section } from './types.js';
import { getMatchingGroup } from './proPresenterMatchingGroupDeriver.js';
import { COMMA } from './constants.js';
import {
  getCharWithMarkup,
  getCharWithoutMarkup,
  getMetaSectionsFromTitle,
  getSongInSectionTuples,
  getTitleBySections,
} from './core.js';
import { getMatchingSubGroupLabel } from './proPresenterMatchingSubGroupLabelDeriver.js';

const { difference, first, identity, isEmpty, pickBy, without } = lodash;

export const parseSong = (songContent: string): Song => {
  const sectionTuples = getSongInSectionTuples(songContent);

  const definedSequenceWithMarkup = sectionTuples[3]
    .split(COMMA)
    .map(getCharWithMarkup);

  const hashMap = {} as Record<string, string>;
  const sections = [] as Section[];
  let rawTitle = '';

  for (
    let sectionIndex = 0;
    sectionIndex < sectionTuples.length;
    sectionIndex = sectionIndex + 2
  ) {
    const sectionIdentifier = sectionTuples[sectionIndex];
    const songSectionContent = sectionTuples[sectionIndex + 1];

    hashMap[sectionIdentifier] = songSectionContent;

    if (sectionIdentifier === SongSection.TITLE) {
      rawTitle = songSectionContent;
      hashMap[sectionIdentifier] = first(
        getTitleBySections(songSectionContent),
      ) as string;
    }

    if (
      sectionIdentifier !== SongSection.TITLE &&
      sectionIdentifier !== SongSection.SEQUENCE
    ) {
      sections.push({
        sectionIdentifier,
        sectionGroup: getMatchingGroup(getCharWithoutMarkup(sectionIdentifier)),
        subSectionLabel: getMatchingSubGroupLabel(
          getCharWithoutMarkup(sectionIdentifier),
          definedSequenceWithMarkup.map(getCharWithoutMarkup),
        ),
        content: songSectionContent,
      });
    }
  }

  const actualSections = without(
    Object.keys(hashMap),
    SongSection.TITLE,
    SongSection.SEQUENCE,
  );

  const mismatchingSequence = difference(
    actualSections,
    definedSequenceWithMarkup,
  );

  if (!isEmpty(mismatchingSequence)) {
    throw new Error(
      `The following are present in the content but not in the sequence: ${mismatchingSequence}.`,
    );
  }

  const titleContent = hashMap[SongSection.TITLE];
  const metaSectionsFromTitle = getMetaSectionsFromTitle(rawTitle) as Record<
    SongMeta,
    string
  >;

  return pickBy(
    {
      id: metaSectionsFromTitle[SongMeta.ID],
      title: titleContent,
      sequence: definedSequenceWithMarkup,
      contentHash: metaSectionsFromTitle[SongMeta.CONTENT_HASH],
      verses: sections,
    },
    identity,
  ) as Song;
};
