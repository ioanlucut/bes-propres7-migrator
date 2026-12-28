import { SequenceChar } from './types.js';
import { DOT, EMPTY_STRING, SLASH } from './constants.js';
import lodash from 'lodash';

const { uniq } = lodash;

export const getMatchingSubGroupLabel = (
  songSectionIdentifier: string,
  definedSequenceWithMarkup: string[],
) => {
  const maybeMatch = new RegExp(
    `(${SequenceChar.PRECHORUS}|${SequenceChar.CHORUS}|${SequenceChar.BRIDGE}|${SequenceChar.VERSE}|${SequenceChar.RECITAL})([1-9]\\d*)(\\.?)([1-9]\\d*)?$`,
    'gi',
  ).exec(songSectionIdentifier);

  if (maybeMatch) {
    const [match, sequenceChar, mainIdentifier, , maybeSubSectionIdentifier] =
      maybeMatch;
    if (!match.includes(DOT)) {
      return EMPTY_STRING;
    }

    const theNumberOfTotalSubSequences = uniq(definedSequenceWithMarkup).filter(
      (sequence) => sequence.includes(`${sequenceChar}${mainIdentifier}${DOT}`),
    );

    return [
      maybeSubSectionIdentifier,
      theNumberOfTotalSubSequences.length,
    ].join(SLASH);
  }

  return EMPTY_STRING;
};
