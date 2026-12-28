import type { Presentation } from '../proto/presentation.js';

/** Mismatch counts by field path. Never holds song content, names or IDs. */
export type Mismatches = Map<string, number>;

const SLIDE_PATH = 'cues[].actions[].slide.presentation.baseSlide';

const DEFINITION_PATHS = new Set([
  'uuid',
  'cues[].uuid',
  'cues[].actions[].uuid',
  `${SLIDE_PATH}.uuid`,
  `${SLIDE_PATH}.elements[].element.uuid`,
  'cueGroups[].group.uuid',
  'arrangements[].uuid',
]);

const REFERENCE_TARGET_PATHS = new Map([
  ['cueGroups[].cueIdentifiers[]', 'cues[].uuid'],
  ['arrangements[].groupIdentifiers[]', 'cueGroups[].group.uuid'],
  ['selectedArrangement', 'arrangements[].uuid'],
]);

export const MACRO_UUID_PATH =
  'cues[].actions[].macro.identification.parameterUuid.string';

const RANDOM_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Visit = (path: string, expected: unknown, actual: unknown) => boolean;

export const addMismatch = (
  mismatches: Mismatches,
  path: string,
  reason: string,
) => {
  const key = `${path}: ${reason}`;
  mismatches.set(key, (mismatches.get(key) ?? 0) + 1);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * Strict comparison of decoded values, bytes included. `visit` may claim a path
 * by returning `true`, which leaves its comparison to the caller. Paths only
 * name properties of `expected`, since those of `actual` may be private values.
 */
export const compareValues = (
  expected: unknown,
  actual: unknown,
  mismatches: Mismatches,
  visit: Visit = () => false,
  path = '',
): void => {
  if (visit(path, expected, actual)) {
    return;
  }

  if (expected instanceof Uint8Array && actual instanceof Uint8Array) {
    if (Buffer.compare(expected, actual) !== 0) {
      addMismatch(mismatches, path, 'bytes differ');
    }
    return;
  }

  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      addMismatch(mismatches, path, 'length differs');
      return;
    }
    expected.forEach((item, index) =>
      compareValues(item, actual[index], mismatches, visit, `${path}[]`),
    );
    return;
  }

  if (
    isObject(expected) &&
    isObject(actual) &&
    Object.getPrototypeOf(expected) === Object.getPrototypeOf(actual)
  ) {
    const toChildPath = (key: string) => (path ? `${path}.${key}` : key);

    Object.keys(expected).forEach((key) => {
      const childPath = toChildPath(key);

      if (!Object.hasOwn(actual, key)) {
        addMismatch(mismatches, childPath, 'is missing');
        return;
      }
      compareValues(expected[key], actual[key], mismatches, visit, childPath);
    });
    Object.keys(actual)
      .filter((key) => !Object.hasOwn(expected, key))
      .forEach(() =>
        addMismatch(mismatches, toChildPath('<unknown>'), 'is unexpected'),
      );
    return;
  }

  if (!Object.is(expected, actual)) {
    addMismatch(mismatches, path, 'value differs');
  }
};

type UuidPair = { path: string; expected: string; actual: string };

const isUuidMessage = (value: unknown): value is { string: string } =>
  isObject(value) &&
  Object.keys(value).length === 1 &&
  typeof value.string === 'string';

/** Everything except generated UUIDs must be equal; those must be isomorphic. */
export const comparePresentations = (
  expected: Presentation,
  actual: Presentation,
  mismatches: Mismatches,
) => {
  const definitions: UuidPair[] = [];
  const references: UuidPair[] = [];

  compareValues(expected, actual, mismatches, (path, left, right) => {
    const isDefinition = DEFINITION_PATHS.has(path);

    if (
      !(isDefinition || REFERENCE_TARGET_PATHS.has(path)) ||
      !isUuidMessage(left) ||
      !isUuidMessage(right)
    ) {
      return false;
    }
    (isDefinition ? definitions : references).push({
      path,
      expected: left.string,
      actual: right.string,
    });
    return true;
  });

  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();

  definitions.forEach(({ path, expected: left, actual: right }) => {
    if (
      (forward.has(left) && forward.get(left) !== right) ||
      (reverse.has(right) && reverse.get(right) !== left)
    ) {
      addMismatch(mismatches, path, 'UUID mapping is not one-to-one');
      return;
    }
    forward.set(left, right);
    reverse.set(right, left);
  });

  references.forEach(({ path, expected: left, actual: right }) => {
    if (forward.get(left) !== right || reverse.get(right) !== left) {
      addMismatch(mismatches, path, 'reference points elsewhere');
    }
  });
};

/**
 * Checks one presentation on its own: references resolve to the right kind of
 * object, the macro is the configured one, and every generated UUID is a random
 * v4 UUID that is neither the macro nor in `usedUuids` yet. Only the actions of one cue may share
 * a slide, which is how the intro cue reuses its slide and element.
 */
export const checkPresentationUuids = (
  presentation: Presentation,
  macroUuid: string,
  usedUuids: Set<string>,
  mismatches: Mismatches,
) => {
  const targets = new Map<string, Set<string>>();
  const references: { path: string; uuid: string }[] = [];
  const ownUuids: { path: string; uuid: string }[] = [];
  let macroCount = 0;

  compareValues(presentation, presentation, mismatches, (path, value) => {
    if (path === MACRO_UUID_PATH) {
      macroCount += 1;
      if (value !== macroUuid) {
        addMismatch(mismatches, path, 'is not the configured macro');
      }
    }
    if (isUuidMessage(value) && DEFINITION_PATHS.has(path)) {
      targets.set(path, (targets.get(path) ?? new Set()).add(value.string));
      if (!path.startsWith(SLIDE_PATH)) {
        ownUuids.push({ path, uuid: value.string });
      }
    }
    if (isUuidMessage(value) && REFERENCE_TARGET_PATHS.has(path)) {
      references.push({ path, uuid: value.string });
    }
    return false;
  });

  if (macroCount !== 1) {
    addMismatch(mismatches, MACRO_UUID_PATH, 'must occur exactly once');
  }

  presentation.cues.forEach(({ actions }) => {
    const slideUuidsOfCue = new Map<string, string>();

    actions.forEach(({ slide }) => {
      const baseSlide = slide?.presentation?.baseSlide;
      const elementPath = `${SLIDE_PATH}.elements[].element.uuid`;

      [
        { path: `${SLIDE_PATH}.uuid`, uuid: baseSlide?.uuid?.string },
        ...(baseSlide?.elements ?? []).map(({ element }) => ({
          path: elementPath,
          uuid: element?.uuid?.string,
        })),
      ].forEach(({ path, uuid = '' }) => {
        if (slideUuidsOfCue.get(uuid) !== path) {
          slideUuidsOfCue.set(uuid, path);
          ownUuids.push({ path, uuid });
        }
      });
    });
  });

  ownUuids.forEach(({ path, uuid }) => {
    if (!RANDOM_UUID_REGEX.test(uuid)) {
      addMismatch(mismatches, path, 'is not a random UUID');
    }
    if (uuid === macroUuid) {
      addMismatch(mismatches, path, 'reuses the macro UUID');
    }
    if (usedUuids.has(uuid)) {
      addMismatch(mismatches, path, 'UUID is not fresh');
    }
    usedUuids.add(uuid);
  });

  references.forEach(({ path, uuid }) => {
    const targetPath = REFERENCE_TARGET_PATHS.get(path) as string;

    if (!targets.get(targetPath)?.has(uuid)) {
      addMismatch(mismatches, path, 'reference does not resolve');
    }
  });
};
