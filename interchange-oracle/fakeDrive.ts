import type { drive_v3 } from '@googleapis/drive';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import { OracleError } from '../corpus-oracle/verifyBuild.js';
import { runDeploy } from '../src/cli/runDeploy.js';
import { getVersionedDir } from '../src/core.js';

export type BundleSong = {
  fileName: string;
  id: string;
  contentHash: string;
  title: string;
  sections: { id: string; text: string }[];
  sequence: string[];
};

/** Files keep their insertion order, which is the order of their uploads. */
export type Folder = { name: string; files: Map<string, Buffer> };

export type Release = {
  failed: boolean;
  driveClients: number;
  /** Repeated uploads of one name into one folder. Drive would keep both. */
  duplicateUploads: number;
  /** Uploads to an earlier folder, or not to exactly one new folder. */
  misplacedUploads: number;
  /** Every new entry of the output folder. Nothing if it was not created. */
  staged?: Folder[];
  /** Every new Drive folder. */
  published: Folder[];
};

export type ReleaseOptions = {
  songs: BundleSong[];
  /** The fake Drive. A release adds its folder here, also a partial one. */
  drive?: Folder[];
  force?: boolean;
  failUploadOf?: string;
};

type CreateRequest = {
  requestBody: { name: string; parents?: string[] };
  media: { body?: Readable };
};

const ROOT_ID = 'FAKE_ROOT';
const POLL_MS = 50;

export const readFolder = (dir: string): Folder => ({
  name: path.basename(dir),
  files: new Map(
    fs
      .readdirSync(dir)
      .map((name) => [name, fs.readFileSync(path.join(dir, name))]),
  ),
});

/** Answers the requests of a release from memory, without a login or network. */
export const createFakeClient = (drive: Folder[], failUploadOf?: string) => {
  const uploads = new Set<string>();
  const counts = { duplicateUploads: 0, misplacedUploads: 0 };
  const earlierFolders = drive.length;

  const client = {
    files: {
      create: async ({ requestBody, media }: CreateRequest) => {
        const { name, parents = [] } = requestBody;
        const folder = drive[Number(parents[0])];

        if (parents.length === 1 && parents[0] === ROOT_ID) {
          drive.push({ name, files: new Map() });
          return { data: { id: String(drive.length - 1), name } };
        }

        const uploadId = `${parents[0]}/${name}`;
        // Drive accepts this, so only the count shows it, in every outcome.
        if (
          parents.length !== 1 ||
          !drive.slice(earlierFolders).includes(folder)
        ) {
          counts.misplacedUploads += 1;
          return { data: { id: uploadId, name } };
        }

        counts.duplicateUploads += uploads.has(uploadId) ? 1 : 0;
        uploads.add(uploadId);

        const content = Buffer.concat(await (media.body as Readable).toArray());
        if (name === failUploadOf) {
          throw new Error('The fake Drive rejects this upload.');
        }
        folder.files.set(name, content);
        return { data: { id: uploadId, name } };
      },
      list: async ({ q }: { q: string }) => {
        const [, parent, name] =
          /^'(.+)' in parents and (?:mimeType|name) = '(.+)'$/.exec(q) ?? [];
        const files =
          parent === ROOT_ID
            ? drive.map((folder, index) => ({
                id: String(index),
                name: folder.name,
              }))
            : [...drive[Number(parent)].files.keys()]
                .filter((fileName) => fileName === name)
                .map((fileName) => ({
                  id: `${parent}/${fileName}`,
                  name: fileName,
                }));
        return { data: { files } };
      },
      get: async ({ fileId }: { fileId: string }) => {
        const [folder, name] = fileId.split('/');
        return {
          data: JSON.parse(String(drive[Number(folder)].files.get(name))),
        };
      },
    },
  } as unknown as drive_v3.Drive;

  return { client, counts };
};

/** Folder names have seconds, so a later release must start in a later one. */
const waitUntilAfter = async (drive: Folder[]) => {
  const [latest = ''] = drive
    .map(({ name }) => name)
    .sort()
    .reverse();

  if (latest > getVersionedDir()) {
    throw new OracleError('A fake Drive folder is not from the past.');
  }
  while (latest === getVersionedDir()) {
    await sleep(POLL_MS);
  }
};

/** Runs the deploy command for a fake Drive, each time with a new staging. */
export const createReleaser = ({
  configPath,
  workDir,
}: {
  configPath: string;
  workDir: string;
}) => {
  const releasesDir = fs.mkdtempSync(path.join(workDir, 'releases-'));
  let count = 0;

  return async ({
    songs,
    drive = [],
    force = false,
    failUploadOf,
  }: ReleaseOptions): Promise<Release & { stagingDir: string }> => {
    const releaseDir = path.join(releasesDir, String(count++));
    const input = path.join(releaseDir, 'bundle.json');
    const outDir = path.join(releaseDir, 'out');
    const folderCount = drive.length;
    const { client, counts } = createFakeClient(drive, failUploadOf);
    let driveClients = 0;
    let failed = false;

    fs.mkdirSync(releaseDir);
    fs.writeFileSync(input, JSON.stringify({ version: 1, songs }));
    await waitUntilAfter(drive);

    try {
      await runDeploy({
        args: [
          ...['--input', input, '--config', configPath],
          ...['--out-dir', outDir, '--target', 'gdrive'],
          ...(force ? ['--force-all'] : []),
        ],
        env: {
          TZ: process.env.TZ,
          CONNECT_TO_G_DRIVE: 'true',
          GDRIVE_ROOT_FOLDER_ID: ROOT_ID,
          GDRIVE_BES_CLIENT_ID: 'FAKE',
          GDRIVE_BES_CLIENT_SECRET: 'FAKE',
          GDRIVE_BES_CLIENT_REFRESH_TOKEN: 'FAKE',
        },
        createDriveClient: () => {
          driveClients += 1;
          return client;
        },
      });
    } catch {
      // The caller compares this with the expected result.
      failed = true;
    }

    const staged = fs.existsSync(outDir)
      ? fs
          .readdirSync(outDir)
          .map((name) => readFolder(path.join(outDir, name)))
      : undefined;

    return {
      failed,
      driveClients,
      ...counts,
      stagingDir: path.join(outDir, staged?.[0]?.name ?? ''),
      staged,
      published: drive.slice(folderCount),
    };
  };
};

export type Releaser = ReturnType<typeof createReleaser>;
