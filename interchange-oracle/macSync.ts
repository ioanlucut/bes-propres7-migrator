import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { toProFileName } from '../corpus-oracle/verifyBuild.js';
import { type BundleSong, type Folder, readFolder } from './fakeDrive.js';
import {
  createFixture,
  createReleaseVerifier,
  type ExpectedRelease,
  type MatrixOptions,
  RENAMED_FILE_NAME,
  toIncrementalRelease,
  toInventory,
} from './releaseMatrix.js';

const LIBRARY = 'Interchange library';
const EMPTY_FOLDER: Folder = { name: '', files: new Map() };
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

type SongRecord = {
  file_name: string;
  deployment: string;
  sha256: string;
  status: string;
  last_status: string;
};

/** What the sync must know about one song, and whether its file is pending. */
type ExpectedRecord = {
  fileName: string;
  folder: Folder;
  deployment: string;
  status: 'staged' | 'verified' | 'retired';
  lastStatus: 'VERIFIED' | 'OUTDATED' | 'MISSING';
};

const getSongFiles = ({ files }: Folder) =>
  new Map([...files].filter(([name]) => name.endsWith('.pro')));

const readState = (statePath: string) => {
  const { songs = {}, old_titles: oldTitles = [] } = fs.existsSync(statePath)
    ? (JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        songs: Record<string, SongRecord>;
        old_titles: [string, string | null][];
      })
    : {};
  return { songs, oldTitles };
};

const toSortedJson = (values: unknown[]) =>
  JSON.stringify(values.map((value) => JSON.stringify(value)).sort());

/**
 * Feeds generated releases to the sync script of the presentation Mac. All of
 * its folders, its home and the workspace database are below `workDir`.
 */
export const runMacScenario = async (
  options: MatrixOptions & {
    syncDir: string;
    workDir: string;
    v2Dir: string;
    v2RepeatDir: string;
  },
) => {
  const { syncDir, workDir, baseDir, v2Dir, v2RepeatDir, release } = options;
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
    const deployment = toDeploymentName((deployments += 1));
    const dir = path.join(source, deployment);
    fs.mkdirSync(dir);
    files.forEach((content, name) =>
      fs.writeFileSync(path.join(dir, name), content),
    );
    return deployment;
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
    expectedRecords: Map<string, ExpectedRecord>,
    expectedOldTitles: [string, string | null][] = [],
    releaseMismatches: string[] = [],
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
    const { songs: records, oldTitles } = readState(
      path.join(state, 'state.json'),
    );
    const expectedSongs = [...expectedRecords].map(([id, record]) => ({
      ...record,
      id,
      file: toProFileName(record.fileName),
      content: record.folder.files.get(toProFileName(record.fileName)),
    }));
    const expectedPending = expectedSongs.filter(
      ({ status }) => status === 'staged',
    );
    const mismatches = [
      { isCorrect: exitCode === 0, message: 'sync: failed' },
      {
        isCorrect:
          actual.size === expectedPending.length &&
          expectedPending.every(
            ({ file, content }) => content && actual.get(file)?.equals(content),
          ),
        message: 'pending: files differ',
      },
      {
        isCorrect:
          toSortedJson(
            Object.entries(records).map(([key, record]) => [
              key,
              record.file_name,
              record.deployment,
              record.sha256,
              record.status,
              record.last_status,
            ]),
          ) ===
          toSortedJson(
            expectedSongs.map(
              ({ id, file, content, deployment, status, lastStatus }) => [
                `id:${id}`,
                file,
                deployment,
                content && createHash('sha256').update(content).digest('hex'),
                status,
                lastStatus,
              ],
            ),
          ),
        message: 'state: songs differ',
      },
      {
        isCorrect: toSortedJson(oldTitles) === toSortedJson(expectedOldTitles),
        message: 'state: old titles differ',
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

    steps.push({
      name,
      pending: actual.size,
      mismatches: [
        ...releaseMismatches.map((mismatch) => `release: ${mismatch}`),
        ...mismatches,
      ],
    });
  };

  const toRecords = (
    folder: Folder,
    deployment: string,
    lastStatus: ExpectedRecord['lastStatus'],
  ) =>
    new Map(
      options.songs.map(({ id, fileName }): [string, ExpectedRecord] => [
        id,
        {
          fileName,
          folder,
          deployment,
          status: lastStatus === 'VERIFIED' ? 'verified' : 'staged',
          lastStatus,
        },
      ]),
    );
  const [v1, v2, v2Repeat] = [baseDir, v2Dir, v2RepeatDir].map(readFolder);

  const v1Name = deliver(v1);
  workspace.importFiles(getSongFiles(v1));
  sync('text release already in library', toRecords(v1, v1Name, 'VERIFIED'));
  const v2Name = deliver(v2);
  sync('JSON release over text library', toRecords(v2, v2Name, 'OUTDATED'));
  workspace.importFiles(getSongFiles(v2));
  sync('JSON release imported', toRecords(v2, v2Name, 'VERIFIED'));
  const repeatName = deliver(v2Repeat);
  sync('repeated JSON release', toRecords(v2Repeat, repeatName, 'OUTDATED'));
  workspace.importFiles(getSongFiles(v2Repeat));
  const records = toRecords(v2Repeat, repeatName, 'VERIFIED');
  sync('repeated JSON release imported', records);

  const { editedFirst, second, third, others, toExpected, expectedEdit } =
    createFixture(options);
  const renamed = { ...second, fileName: RENAMED_FILE_NAME };
  const drive = [v2Repeat];
  const verify = createReleaseVerifier(options);
  const releaseChange = async (
    songs: BundleSong[],
    expected: Omit<ExpectedRelease, 'inventory'>,
  ) => {
    const result = await release({ songs, drive });
    const folder = result.published[0] ?? EMPTY_FOLDER;
    return {
      folder,
      deployment: deliver(folder),
      mismatches: verify(result, {
        ...expected,
        inventory: toInventory(songs),
      }),
    };
  };

  const change = await releaseChange(
    [editedFirst, renamed, ...others],
    toIncrementalRelease(
      [expectedEdit, { ...toExpected(second), fileName: RENAMED_FILE_NAME }],
      [second.fileName, third.fileName],
    ),
  );
  const pendingRecord = {
    folder: change.folder,
    deployment: change.deployment,
    status: 'staged',
  } as const;
  const oldTitles: [string, string | null][] = [
    [toTitle(second.fileName), toTitle(RENAMED_FILE_NAME)],
    [toTitle(third.fileName), null],
  ];

  // The removed song keeps its record, because its import was verified.
  records
    .set(editedFirst.id, {
      ...pendingRecord,
      fileName: editedFirst.fileName,
      lastStatus: 'OUTDATED',
    })
    .set(second.id, {
      ...pendingRecord,
      fileName: RENAMED_FILE_NAME,
      lastStatus: 'MISSING',
    });
  sync(
    'songs edited, renamed and removed',
    records,
    oldTitles,
    change.mismatches,
  );

  const removal = await releaseChange(
    [renamed, ...others],
    toIncrementalRelease([], [editedFirst.fileName]),
  );
  records.set(editedFirst.id, {
    ...pendingRecord,
    fileName: editedFirst.fileName,
    status: 'retired',
    lastStatus: 'OUTDATED',
  });
  sync(
    'pending song removed',
    records,
    [...oldTitles, [toTitle(editedFirst.fileName), null]],
    removal.mismatches,
  );

  return steps;
};
