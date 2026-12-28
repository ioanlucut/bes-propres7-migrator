import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { OracleError } from '../corpus-oracle/verifyBuild.js';

// An allowlist, so no credential, agent or Git setting of the caller applies.
const getEnv = () =>
  ({
    PATH: process.env.PATH,
    LC_ALL: 'C',
    // A partial clone must fail instead of fetching a missing object.
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
  }) as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv;

const runGit = (repo: string, args: string[]) =>
  spawnSync(
    'git',
    [
      ...['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false'],
      ...['-C', repo, ...args],
    ],
    { encoding: 'utf8', env: getEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );

// They start programs or change file content, in `status` and in `archive`.
const CONTENT_SETTINGS =
  '^(filter|tar)\\.|^core\\.(attributesfile|autocrlf|eol|safecrlf)$';
const NO_SETTING_FOUND = 1;

/** Accepts only a clone whose own settings leave the committed files alone. */
const assertPlainClone = (repo: string) => {
  // Includes other files that the configuration of the clone names.
  const settings = runGit(repo, [
    ...['config', '--includes', '--name-only', '--get-regexp'],
    CONTENT_SETTINGS,
  ]);
  // Shared by all worktrees of the clone.
  const attributes = runGit(repo, [
    'rev-parse',
    '--git-path',
    'info/attributes',
  ]);
  const attributesPath = path.resolve(repo, attributes.stdout.trim());

  if (
    settings.status !== NO_SETTING_FOUND ||
    attributes.status !== 0 ||
    fs.lstatSync(attributesPath, { throwIfNoEntry: false })
  ) {
    throw new OracleError(
      'A clone has its own filters, attributes or line endings. Use a plain clone.',
    );
  }
};

/** Reads local objects only. Errors never quote Git, which can name files. */
export const git = (repo: string, ...args: string[]) => {
  if (['status', 'archive'].includes(args[0])) {
    assertPlainClone(repo);
  }

  const { status, stdout } = runGit(repo, args);

  if (status !== 0) {
    throw new OracleError(`"git ${args[0]}" failed. Is the commit available?`);
  }
  return stdout.trim();
};

export const isDirectoryOutsideGit = (dir: string) =>
  Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) &&
  // Any other failure proves nothing about the folder.
  String(runGit(dir, ['rev-parse', '--git-dir']).stderr).includes(
    'not a git repository',
  );
