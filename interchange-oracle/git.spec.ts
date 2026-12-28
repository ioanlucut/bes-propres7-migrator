import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { git, isDirectoryOutsideGit } from './git.js';

const PRIVATE_NAME = 'PRIVATE_SENTINEL';

describe('git', () => {
  const originalEnv = process.env;
  let tempDir: string;
  let repo: string;
  let marker: string;

  const setup = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: originalEnv.PATH,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'ANY',
        GIT_AUTHOR_EMAIL: 'any@example.com',
        GIT_COMMITTER_NAME: 'ANY',
        GIT_COMMITTER_EMAIL: 'any@example.com',
      } as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv,
    }).trim();

  const writeScript = (filePath: string, content: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `#!/bin/sh\n${content}\n`, { mode: 0o755 });
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp7-git-'));
    repo = path.join(tempDir, 'repo');
    marker = path.join(tempDir, 'marker');
    fs.mkdirSync(repo);
    setup('init', '-q');
    fs.writeFileSync(path.join(repo, PRIVATE_NAME), 'content');
    setup('add', '.');
    setup('commit', '-qm', 'ANY');
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('starts no transport for an object that a partial clone lacks', () => {
    const blob = setup('rev-parse', `HEAD:${PRIVATE_NAME}`);
    Object.entries({
      'core.repositoryFormatVersion': '1',
      'extensions.partialClone': 'origin',
      'remote.origin.promisor': 'true',
      // A local command instead of a network or SSH connection.
      'remote.origin.url': `ext::touch ${marker}`,
      'protocol.ext.allow': 'always',
    }).forEach(([key, value]) => setup('config', key, value));
    fs.rmSync(path.join(repo, '.git/objects', blob.slice(0, 2), blob.slice(2)));

    expect(() =>
      git(repo, 'archive', '-o', path.join(tempDir, 'any.tar'), 'HEAD'),
    ).toThrow('"git archive" failed. Is the commit available?');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('passes no setting or credential of the caller to Git', () => {
    const log = path.join(tempDir, 'env.log');
    writeScript(path.join(tempDir, 'bin/git'), `env > '${log}'`);
    process.env = {
      ...originalEnv,
      PATH: [path.join(tempDir, 'bin'), originalEnv.PATH].join(path.delimiter),
      GIT_DIR: PRIVATE_NAME,
      GIT_SSH_COMMAND: PRIVATE_NAME,
      GIT_ASKPASS: PRIVATE_NAME,
      SSH_AUTH_SOCK: PRIVATE_NAME,
      GIT_CONFIG_PARAMETERS: PRIVATE_NAME,
      GDRIVE_BES_CLIENT_SECRET: PRIVATE_NAME,
      HOME: PRIVATE_NAME,
    };

    git(repo, 'rev-parse', 'HEAD');

    const env = fs.readFileSync(log, 'utf8').split('\n');
    expect(env.join('\n')).not.toContain(PRIVATE_NAME);
    expect(env).toEqual(
      expect.arrayContaining([
        'GIT_NO_LAZY_FETCH=1',
        'GIT_ALLOW_PROTOCOL=',
        'GIT_TERMINAL_PROMPT=0',
        'GIT_CONFIG_NOSYSTEM=1',
        'GIT_NO_REPLACE_OBJECTS=1',
      ]),
    );
  });

  it('runs no program from the configuration or hooks of the repository', () => {
    const hook = path.join(tempDir, 'monitor');
    writeScript(hook, `touch '${marker}'`);
    writeScript(
      path.join(repo, '.git/hooks/post-index-change'),
      `touch '${marker}'`,
    );
    setup('config', 'core.fsmonitor', hook);
    fs.utimesSync(path.join(repo, PRIVATE_NAME), 1, 1);

    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(fs.existsSync(marker)).toBe(false);
  });

  describe('settings of the clone that change file content', () => {
    const MESSAGE =
      'A clone has its own filters, attributes or line endings. Use a plain clone.';
    const archive = (dir: string) =>
      git(dir, 'archive', '-o', path.join(tempDir, 'any.tar'), 'HEAD');
    const useFilter = (...configArgs: string[]) => {
      const filter = path.join(tempDir, PRIVATE_NAME);
      writeScript(filter, `touch '${marker}'\ncat`);
      ['clean', 'smudge'].forEach((step) =>
        setup(
          'config',
          ...configArgs,
          `filter.${PRIVATE_NAME}.${step}`,
          filter,
        ),
      );
    };
    // A changed time makes Git read the file again, through its clean filter.
    const touchSong = () => fs.utimesSync(path.join(repo, PRIVATE_NAME), 1, 1);

    beforeEach(() => {
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        `* filter=${PRIVATE_NAME}\n`,
      );
      setup('add', '.');
      setup('commit', '-qm', 'ANY');
    });

    it.each<[string, () => void]>([
      ['a filter', () => useFilter()],
      [
        'a filter in an included file',
        () => {
          const included = path.join(tempDir, 'included');
          useFilter('--file', included);
          setup('config', 'include.path', included);
        },
      ],
      ['a tar command', () => setup('config', 'tar.tar.command', 'cat')],
      [
        'an attributes file',
        () => setup('config', 'core.attributesFile', PRIVATE_NAME),
      ],
      ['line endings', () => setup('config', 'core.autocrlf', 'true')],
      [
        'local attributes',
        () => {
          fs.mkdirSync(path.join(repo, '.git/info'), { recursive: true });
          fs.writeFileSync(
            path.join(repo, '.git/info/attributes'),
            `${PRIVATE_NAME} export-ignore\n`,
          );
        },
      ],
    ])('rejects %s, also from a linked worktree', (_case, prepare) => {
      const worktree = path.join(tempDir, 'worktree');
      setup('worktree', 'add', '-q', worktree);
      prepare();
      touchSong();

      [repo, worktree].forEach((dir) => {
        expect(() => git(dir, 'status', '--porcelain')).toThrow(MESSAGE);
        expect(() => archive(dir)).toThrow(MESSAGE);
      });
      expect(fs.existsSync(marker)).toBe(false);
    });

    it('accepts a committed attribute without a local filter', () => {
      touchSong();

      expect(git(repo, 'status', '--porcelain')).toBe('');
      expect(() => archive(repo)).not.toThrow();
    });
  });

  it('reads the original commit instead of its replacement', () => {
    const original = setup('rev-parse', 'HEAD');
    const tree = setup('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(repo, 'other'), 'ANY');
    setup('add', '.');
    setup('commit', '-qm', 'ANY');
    setup('replace', original, setup('rev-parse', 'HEAD'));

    expect(git(repo, 'rev-parse', `${original}^{tree}`)).toBe(tree);
  });

  it('sees changes and archives files in a linked worktree', () => {
    const worktree = path.join(tempDir, 'worktree');
    const archive = path.join(tempDir, 'any.tar');
    setup('worktree', 'add', '-q', worktree);

    expect(git(worktree, 'status', '--porcelain')).toBe('');
    git(worktree, 'archive', '-o', archive, 'HEAD');
    expect(
      execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim(),
    ).toBe(PRIVATE_NAME);
    fs.writeFileSync(path.join(worktree, 'new'), 'ANY');
    expect(git(worktree, 'status', '--porcelain')).toBe('?? new');
    expect(isDirectoryOutsideGit(worktree)).toBe(false);
    expect(isDirectoryOutsideGit(tempDir)).toBe(true);
  });

  it('does not take a missing Git for a folder outside Git', () => {
    process.env = { ...originalEnv, PATH: tempDir };

    expect(isDirectoryOutsideGit(tempDir)).toBe(false);
  });
});
