import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { toProFileName } from '../corpus-oracle/verifyBuild.js';
import {
  type BundleSong,
  type Folder,
  readFolder,
  type Releaser,
} from './fakeDrive.js';
import { toInventory } from './releaseMatrix.js';

const LIBRARY = 'Interchange library';
const RENAMED_FILE_NAME = 'Interchange renamed song.txt';
// Synthetic folder names, so the order never depends on how fast builds are.
const toDeploymentName = (day: number) => `2001-01-0${day}-00:00:00`;

const toTitle = (fileName: string) => fileName.replace(/\.(txt|pro)$/i, '');
const toKey = (fileName: string) =>
  `${LIBRARY}/${toTitle(fileName)}`.normalize('NFC').toLowerCase();

const createHashOf = (contents: Iterable<string | Uint8Array>) => {
  const hash = createHash('sha256');
  for (const content of contents) {
    hash.update(content).update('\0');
  }
  return hash.digest('hex');
};

/** Only the columns that the sync reads. A snapshot is the imported file. */
const createWorkspace = (dbPath: string) => {
  const connect = <T>(use: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(dbPath);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };

  connect((db) =>
    db.exec(`CREATE TABLE workspace_streams (
      kind TEXT NOT NULL, scope INTEGER NOT NULL, location_type INTEGER NOT NULL,
      availability INTEGER NOT NULL, core_path_key TEXT PRIMARY KEY,
      snapshot BLOB, updated_at_ms INTEGER NOT NULL)`),
  );

  return {
    importFiles: (files: Map<string, Buffer>) =>
      connect((db) => {
        const insert = db.prepare(`INSERT OR REPLACE INTO workspace_streams
          VALUES ('Presentation', 0, 1, 0, ?, ?, 1)`);
        db.exec('BEGIN');
        files.forEach((content, name) => insert.run(toKey(name), content));
        db.exec('COMMIT');
      }),
    getFingerprint: () =>
      connect((db) =>
        createHashOf(
          db
            .prepare(
              'SELECT core_path_key, snapshot FROM workspace_streams ORDER BY 1',
            )
            .all()
            .flatMap((row) => [
              String(row.core_path_key),
              row.snapshot as Uint8Array,
            ]),
        ),
      ),
  };
};

const getSongFiles = ({ files }: Folder, names = [...files.keys()]) =>
  new Map(
    names
      .filter((name) => name.endsWith('.pro'))
      .map((name) => [name, files.get(name) as Buffer]),
  );

/**
 * Feeds generated releases to the sync script of the presentation Mac. All of
 * its folders, its home and the workspace database are below `workDir`.
 */
export const runMacScenario = async ({
  syncDir,
  workDir,
  v1Dir,
  v2Dir,
  v2RepeatDir,
  songs,
  release,
}: {
  syncDir: string;
  workDir: string;
  v1Dir: string;
  v2Dir: string;
  v2RepeatDir: string;
  songs: BundleSong[];
  release: Releaser;
}) => {
  const macDir = fs.mkdtempSync(path.join(workDir, 'mac-'));
  const [home, source, pending, state, database] = [
    'home',
    'source',
    'pending',
    'state',
    'database',
  ].map((name) => {
    const dir = path.join(macDir, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const dbPath = path.join(database, 'workspace-v1.sqlite3');
  const workspace = createWorkspace(dbPath);
  const steps: { name: string; pending: number; mismatches: string[] }[] = [];
  let deployments = 0;

  const deliver = ({ files }: Folder) => {
    const dir = path.join(source, toDeploymentName((deployments += 1)));
    fs.mkdirSync(dir);
    files.forEach((content, name) =>
      fs.writeFileSync(path.join(dir, name), content),
    );
  };

  const getSourceFingerprint = () =>
    createHashOf(
      fs
        .readdirSync(source)
        .sort()
        .flatMap((name) =>
          [...readFolder(path.join(source, name)).files].flat(),
        ),
    );

  const sync = (
    name: string,
    expectedPending: Map<string, Buffer>,
    expectedStatuses: string[],
    expectedOldTitles: string[] = [],
  ) => {
    const before = [workspace.getFingerprint(), getSourceFingerprint()];
    const { status: exitCode } = spawnSync(
      path.join(syncDir, 'sync-via-gdrive.sh'),
      [
        ...['-s', source, '-o', pending, '--state-dir', state],
        ...['-l', path.join(macDir, 'sync.log')],
        ...['--workspace-db', dbPath, '--library', LIBRARY],
      ],
      {
        stdio: 'ignore',
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: macDir,
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          TZ: process.env.TZ,
        } as Partial<NodeJS.ProcessEnv> as NodeJS.ProcessEnv,
      },
    );
    const actual = readFolder(pending).files;
    const statePath = path.join(state, 'state.json');
    const { songs: records = {}, old_titles: oldTitles = [] } = fs.existsSync(
      statePath,
    )
      ? (JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
          songs: Record<string, { status: string; last_status: string }>;
          old_titles: [string, string | null][];
        })
      : {};
    const pendingStatuses = Object.values(records)
      .filter(({ status }) => status === 'staged')
      .map(({ last_status: lastStatus }) => lastStatus);
    const mismatches = [
      { isCorrect: exitCode === 0, message: 'sync: failed' },
      {
        isCorrect:
          actual.size === expectedPending.size &&
          [...expectedPending].every(([fileName, content]) =>
            actual.get(fileName)?.equals(content),
          ),
        message: 'pending: files differ',
      },
      {
        isCorrect:
          JSON.stringify([...new Set(pendingStatuses)].sort()) ===
          JSON.stringify(expectedStatuses),
        message: 'pending: status differs',
      },
      {
        isCorrect:
          JSON.stringify(oldTitles.map(([title]) => title).sort()) ===
          JSON.stringify([...expectedOldTitles].sort()),
        message: 'library: old titles differ',
      },
      {
        isCorrect: workspace.getFingerprint() === before[0],
        message: 'library: was changed',
      },
      {
        isCorrect: getSourceFingerprint() === before[1],
        message: 'source: was changed',
      },
    ]
      .filter(({ isCorrect }) => !isCorrect)
      .map(({ message }) => message);

    steps.push({ name, pending: actual.size, mismatches });
  };

  const none = new Map<string, Buffer>();
  const [v1, v2, v2Repeat] = [v1Dir, v2Dir, v2RepeatDir].map(readFolder);

  deliver(v1);
  workspace.importFiles(getSongFiles(v1));
  sync('text release already in library', none, []);
  deliver(v2);
  sync('JSON release over text library', getSongFiles(v2), ['OUTDATED']);
  workspace.importFiles(getSongFiles(v2));
  sync('JSON release imported', none, []);
  deliver(v2Repeat);
  sync('repeated JSON release', getSongFiles(v2Repeat), ['OUTDATED']);
  workspace.importFiles(getSongFiles(v2Repeat));
  sync('repeated JSON release imported', none, []);

  const [renamed, removed, removedLater] = toInventory(songs);
  const changedSongs = songs
    .filter(({ id }) => id !== removed.id)
    .map((song) =>
      song.id === renamed.id ? { ...song, fileName: RENAMED_FILE_NAME } : song,
    );
  const drive = [v2Repeat];
  const change = await release({
    // Only the hash changes: it alone decides that the song ships.
    songs: changedSongs.map((song) =>
      song.id === removedLater.id
        ? {
            ...song,
            contentHash: song.contentHash === 'abcdef' ? 'abcdee' : 'abcdef',
          }
        : song,
    ),
    drive,
  });
  const changeFolder = change.published ?? { name: '', files: new Map() };
  const oldTitles = [renamed, removed].map(({ fileName }) => toTitle(fileName));

  deliver(changeFolder);
  sync(
    'songs changed, renamed and removed',
    getSongFiles(changeFolder),
    ['MISSING', 'OUTDATED'],
    oldTitles,
  );

  const removal = await release({
    songs: changedSongs.filter(({ id }) => id !== removedLater.id),
    drive,
  });
  deliver(removal.published ?? { name: '', files: new Map() });
  sync(
    'pending song removed',
    getSongFiles(changeFolder, [toProFileName(RENAMED_FILE_NAME)]),
    ['MISSING'],
    [...oldTitles, toTitle(removedLater.fileName)],
  );

  return steps;
};
