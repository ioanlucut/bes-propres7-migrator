import { Presentation } from '../proto/presentation.js';
import {
  type Config,
  type ConverterDependencies,
  convertSongToProPresenter7,
} from './proPresenter7SongConverter.js';
import type { Song } from './types.js';

/** Compiles a song to the bytes of a `.pro` file, without any IO. */
export const compileSong = (
  song: Song,
  config: Config,
  dependencies?: ConverterDependencies,
): Uint8Array =>
  Presentation.encode(
    convertSongToProPresenter7(song, config, dependencies),
  ).finish();
