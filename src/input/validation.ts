/**
 * An error whose message is safe to print: it names the position of a problem
 * and never the value, because song text, names and IDs can be private.
 */
export class InputError extends Error {}

export const assertInput: (
  condition: boolean,
  path: string,
  requirement: string,
) => asserts condition = (condition, path, requirement) => {
  if (!condition) {
    throw new InputError(`${path} ${requirement}.`);
  }
};

export const toExactObject = <Field extends string>(
  value: unknown,
  path: string,
  fields: readonly Field[],
) => {
  const names =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.keys(value)
      : [];

  assertInput(
    names.length === fields.length &&
      fields.every((field) => names.includes(field)),
    path,
    `must have exactly the fields ${fields.join(', ')}`,
  );
  return value as Record<Field, unknown>;
};

export const toNonEmptyArray = (value: unknown, path: string): unknown[] => {
  assertInput(
    Array.isArray(value) && value.length > 0,
    path,
    'must be a non-empty array',
  );
  return value;
};

export const toMatchingString = (
  value: unknown,
  path: string,
  pattern: RegExp,
  description: string,
) => {
  assertInput(
    typeof value === 'string' && pattern.test(value),
    path,
    `must be ${description}`,
  );
  return value;
};

const LINE_BREAK_OR_CONTROL = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;

export const toSingleLine = (value: unknown, path: string) => {
  assertInput(
    typeof value === 'string' &&
      value !== '' &&
      value === value.trim() &&
      !LINE_BREAK_OR_CONTROL.test(value),
    path,
    'must be one line of text without surrounding spaces or control characters',
  );
  return value;
};

export const toIntegerBetween = (
  value: unknown,
  path: string,
  min: number,
  max: number,
) => {
  assertInput(
    Number.isInteger(value) && Number(value) >= min && Number(value) <= max,
    path,
    `must be an integer from ${min} to ${max}`,
  );
  return Number(value);
};
