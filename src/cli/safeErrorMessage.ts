import { InputError } from '../input/validation.js';

const HTTP_STATUS = /^[1-5]\d{2}$/;
const SYSTEM_ERROR_CODE = /^E[A-Z]+$/;

const getSafeCause = ({ status, code }: { status?: unknown; code?: unknown }) =>
  [status, code]
    .map(String)
    .find(
      (value) => HTTP_STATUS.test(value) || SYSTEM_ERROR_CODE.test(value),
    ) ?? 'unknown cause';

/**
 * Describes an error without song data or credentials. Errors of a release can
 * quote a manifest, a path or a Drive request, so only their code is kept.
 */
export const toSafeErrorMessage = (error: unknown) => {
  if (error instanceof InputError) {
    return error.message;
  }

  const { status, code, message } = Object(error);

  // This one names only options of the command.
  if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    return String(message);
  }
  if (String(code).startsWith('ERR_PARSE_ARGS_')) {
    return 'An option is unknown or an argument has no option. See docs/deploy-command.md.';
  }
  return `The release failed (${getSafeCause({
    status,
    code,
  })}). Details are withheld because they can hold private data. Check --out-dir and, for --target gdrive, the credentials, the root folder and whether a partial folder was uploaded.`;
};
