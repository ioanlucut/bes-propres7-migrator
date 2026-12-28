import { assertUniqueness } from './core.js';
import type { ReleasableSong, SongManifest } from './types.js';

export const generateManifest = async (
  deployableSongs: Pick<ReleasableSong, 'song' | 'fileName'>[],
) => {
  assertUniqueness(deployableSongs.map(({ song }) => song.id));

  return deployableSongs
    .map(
      ({ song: { id, contentHash }, fileName }) =>
        ({
          id,
          fileName,
          contentHash,
        }) as SongManifest,
    )
    .sort((a, b) => a.fileName.localeCompare(b.fileName));
};
