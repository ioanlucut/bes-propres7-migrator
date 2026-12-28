import type { drive_v3 } from '@googleapis/drive';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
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
  staged?: Folder;
  published?: Folder;
};

export type ReleaseOptions = {
  songs: BundleSong[];
  /** The fake Drive. A release adds its folder here, also a partial one. */
  drive?: Folder[];
  force?: boolean;
  failUploadOf?: string;
};

type CreateRequest = {
  requestBody: { name: string; parents: string[] };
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
const createFakeClient = (drive: Folder[], failUploadOf?: string) =>
  ({
    files: {
      create: async ({ requestBody, media }: CreateRequest) => {
        const { name, parents } = requestBody;

        if (parents[0] === ROOT_ID) {
          drive.push({ name, files: new Map() });
          return { data: { id: String(drive.length - 1), name } };
        }

        const content = Buffer.concat(await (media.body as Readable).toArray());
        if (name === failUploadOf) {
          throw new Error('The fake Drive rejects this upload.');
        }
        drive[Number(parents[0])].files.set(name, content);
        return { data: { id: `${parents[0]}/${name}`, name } };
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
  }) as unknown as drive_v3.Drive;

/** Folder names have seconds, so a later release must start in a later one. */
const waitUntilAfter = async (drive: Folder[]) => {
  while (drive.some(({ name }) => name >= getVersionedDir())) {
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
          return createFakeClient(drive, failUploadOf);
        },
      });
    } catch {
      // The caller compares this with the expected result.
      failed = true;
    }

    const [stagingName = ''] = fs.existsSync(outDir)
      ? fs.readdirSync(outDir)
      : [];
    const stagingDir = path.join(outDir, stagingName);

    return {
      failed,
      driveClients,
      stagingDir,
      staged: stagingName ? readFolder(stagingDir) : undefined,
      published: drive[folderCount],
    };
  };
};

export type Releaser = ReturnType<typeof createReleaser>;
