import type { Config } from './proPresenter7SongConverter.js';
import { getDeployableSongs } from './converterService.js';
import './loadEnv.js';
import { releaseSongsLocally } from './releaseSongs.js';

export const convertSongsToPP7FormatLocally = async ({
  sourceDir,
  baseLocalDir,
  config,
}: {
  baseLocalDir: string;
  config: Config;
  sourceDir: string;
}) => {
  const startedAt = new Date();

  await releaseSongsLocally({
    songs: await getDeployableSongs(sourceDir),
    config,
    baseLocalDir,
    startedAt,
  });
};
