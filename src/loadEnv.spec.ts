import { jest } from '@jest/globals';

const mockConfig = jest.fn();

jest.unstable_mockModule('dotenv', () => ({ default: { config: mockConfig } }));

const importNew = (modulePath: string) =>
  jest.isolateModulesAsync(async () => {
    await import(modulePath);
  });

describe('loading of the `.env` file', () => {
  beforeEach(() => {
    mockConfig.mockClear();
  });

  it.each(['../index', './localConverterRunner', './gDriveConverterRunner'])(
    'happens once when %s is imported',
    async (modulePath) => {
      await importNew(modulePath);

      expect(mockConfig.mock.calls).toEqual([[]]);
    },
  );

  it.each(['./releaseSongs', './gDriveClient'])(
    'does not happen when only %s is imported',
    async (modulePath) => {
      await importNew(modulePath);

      expect(mockConfig).not.toHaveBeenCalled();
    },
  );
});
