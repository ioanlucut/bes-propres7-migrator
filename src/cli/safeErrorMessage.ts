import { InputError } from '../input/validation.js';

const HTTP_STATUS = /^[1-5]\d{2}$/;
// A fixed list, because a Drive response can set the code of its error.
const SYSTEM_ERROR_CODES = [
  'EACCES',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EISDIR',
  'EMFILE',
  'ENETUNREACH',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'ENOTFOUND',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ETIMEDOUT',
];

const isSafeCause = (value: unknown) =>
  (typeof value === 'number' && HTTP_STATUS.test(String(value))) ||
  (typeof value === 'string' &&
    (HTTP_STATUS.test(value) || SYSTEM_ERROR_CODES.includes(value)));

/**
 * Describes an error without song data or credentials. Errors of a release can
 * quote a manifest, a path or a Drive request, so only a known code is kept.
 */
export const toSafeErrorMessage = (error: unknown) => {
  if (error instanceof InputError) {
    return error.message;
  }

  const { status, code } = Object(error);
  const cause = [status, code].find(isSafeCause) ?? 'unknown cause';

  return `The release failed (${cause}). Details are withheld because they can hold private data. Check --out-dir and, for --target gdrive, the credentials, the root folder and whether a partial folder was uploaded.`;
};
