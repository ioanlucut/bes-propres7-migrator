import fs from 'fs';
import path from 'path';
import { parseArgs } from 'util';
import { getVersionedDir } from '../core.js';
import type { createGDriveClient } from '../gDriveClient.js';
import { openFileInMemory } from '../gDriveService.js';
import { parsePresentationConfig } from '../input/presentationConfig.js';
import { parseSongBundle } from '../input/songBundle.js';
import { assertInput, InputError } from '../input/validation.js';
import { releaseSongsLocally, releaseSongsToGDrive } from '../releaseSongs.js';

type Env = Readonly<Record<string, string | undefined>>;

const TARGETS = ['local', 'gdrive'] as const;
const DRIVE_ID = /^[\w-]+$/;

const toOnlyValue = <T>(values: T[] | undefined, flag: string) => {
  assertInput(
    values === undefined || values.length === 1,
    flag,
    'must be given only once',
  );
  return values?.[0];
};

const toRequiredValue = (values: string[] | undefined, flag: string) => {
  const value = toOnlyValue(values, flag);
  assertInput(Boolean(value), flag, 'is required');
  return value as string;
};

const parseFlags = (args: string[]) => {
  try {
    // `multiple` makes a repeated flag visible instead of keeping the last one.
    return parseArgs({
      args,
      options: {
        input: { type: 'string', multiple: true },
        config: { type: 'string', multiple: true },
        'out-dir': { type: 'string', multiple: true },
        target: { type: 'string', multiple: true },
        'force-all': { type: 'boolean', multiple: true },
      },
    }).values;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;

    throw new InputError(
      // This message names only the options above, others quote the argument.
      code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
        ? message
        : 'An option is unknown or an argument has no option. See docs/deploy-command.md.',
    );
  }
};

const parseOptions = (args: string[]) => {
  const values = parseFlags(args);
  const inputPath = toRequiredValue(values.input, '--input');
  const configPath = toRequiredValue(values.config, '--config');
  const outDir = toRequiredValue(values['out-dir'], '--out-dir');
  const targetName = toRequiredValue(values.target, '--target');
  const target = TARGETS.find((name) => name === targetName);
  const force = toOnlyValue(values['force-all'], '--force-all') ?? false;

  assertInput(path.isAbsolute(outDir), '--out-dir', 'must be an absolute path');
  assertInput(
    target !== undefined,
    '--target',
    `must be ${TARGETS.join(' or ')}`,
  );
  assertInput(
    !force || target === 'gdrive',
    '--force-all',
    'needs --target gdrive',
  );
  return { inputPath, configPath, outDir, target, force };
};

const toCanonicalTimeZone = (timeZone: string) => {
  try {
    return Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

/** The zone that `Date` uses, or nothing when Node.js did not recognize `TZ`. */
const getProcessTimeZone = () => {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  // Node.js reports `GMT` as an offset, but resolves the name to `UTC`.
  return timeZone === '+00:00' ? 'UTC' : timeZone;
};

// `Intl` accepts any case, but the process does not. Aliases resolve to the
// same zone in both, so only a differently written canonical name is checked.
const assertTimeZone = ({ TZ = '' }: Env) => {
  const timeZone = toCanonicalTimeZone(TZ);

  assertInput(
    timeZone !== undefined &&
      timeZone === getProcessTimeZone() &&
      (TZ === timeZone || TZ.toLowerCase() !== timeZone.toLowerCase()),
    'TZ',
    'must be the exact name of the time zone of this process, such as Europe/Bucharest',
  );
};

const readGDriveSettings = (env: Env) => {
  const getRequired = (name: string) => {
    const value = env[name];
    assertInput(Boolean(value?.trim()), name, 'is required');
    return value as string;
  };

  assertInput(
    env.CONNECT_TO_G_DRIVE === 'true',
    'CONNECT_TO_G_DRIVE',
    'must be exactly "true" for --target gdrive',
  );
  const rootFolderId = getRequired('GDRIVE_ROOT_FOLDER_ID');
  assertInput(
    DRIVE_ID.test(rootFolderId),
    'GDRIVE_ROOT_FOLDER_ID',
    'must be a Drive folder ID',
  );

  return {
    rootFolderId,
    credentials: {
      clientId: getRequired('GDRIVE_BES_CLIENT_ID'),
      clientSecret: getRequired('GDRIVE_BES_CLIENT_SECRET'),
      refreshToken: getRequired('GDRIVE_BES_CLIENT_REFRESH_TOKEN'),
    },
  };
};

const readJson = (filePath: string, flag: string): unknown => {
  let bytes: Buffer;

  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    throw new InputError(
      `${flag} cannot be read (${(error as NodeJS.ErrnoException).code}).`,
    );
  }

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // The original error can quote song text.
    throw new InputError(`${flag} must be a UTF-8 JSON file.`);
  }
};

const discardMessage = () => undefined;

/** Validates everything before the first output folder or Drive request. */
export const runDeploy = async ({
  args,
  env,
  createDriveClient,
}: {
  args: string[];
  env: Env;
  createDriveClient: typeof createGDriveClient;
}) => {
  const startedAt = new Date();
  const { inputPath, configPath, outDir, target, force } = parseOptions(args);

  assertTimeZone(env);
  const gDriveSettings =
    target === 'gdrive' ? readGDriveSettings(env) : undefined;
  const release = {
    songs: parseSongBundle(readJson(inputPath, '--input')),
    config: parsePresentationConfig(
      readJson(configPath, '--config'),
      startedAt.getFullYear(),
    ),
    baseLocalDir: outDir,
    startedAt,
    // The messages of a release name songs, which can be private.
    log: discardMessage,
  };

  if (gDriveSettings) {
    const { rootFolderId, credentials } = gDriveSettings;
    await releaseSongsToGDrive({
      ...release,
      gDrive: {
        getClient: () => createDriveClient(credentials),
        rootFolderId,
        openFile: openFileInMemory,
      },
      force,
    });
  } else {
    await releaseSongsLocally(release);
  }

  console.log(
    `Finished the ${target} release ${getVersionedDir(startedAt)} of a library with ${release.songs.length} song(s).`,
  );
};
