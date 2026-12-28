import fs from 'fs';
import path from 'path';

const EXAMPLE_DIR = path.resolve(
  import.meta.dirname,
  '../docs/examples/harbor-chapel',
);

export const EXAMPLE_BUNDLE_PATH = path.join(EXAMPLE_DIR, 'bundle.json');
export const EXAMPLE_CONFIG_PATH = path.join(EXAMPLE_DIR, 'presentation.json');

/** Loose types on purpose, because the tests break these files in many ways. */
export type JsonObject = Record<string, unknown>;

export type JsonBundle = JsonObject & {
  songs: (JsonObject & { sections: JsonObject[]; sequence: unknown[] })[];
};

export type JsonConfig = JsonObject & {
  ccliSettings: JsonObject;
  fontConfig: JsonObject;
  graphicSize: JsonObject;
};

export const readExampleBundle = (): JsonBundle =>
  JSON.parse(fs.readFileSync(EXAMPLE_BUNDLE_PATH, 'utf8'));

export const readExampleConfig = (): JsonConfig =>
  JSON.parse(fs.readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
