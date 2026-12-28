import { jest } from '@jest/globals';

const ANY_DRIVE = { files: {} };
const mockSetCredentials = jest.fn();
const mockCreateAuthClient = jest.fn();
const mockCreateDrive = jest.fn(() => ANY_DRIVE);

jest.unstable_mockModule('@googleapis/drive', () => ({
  auth: {
    OAuth2: function (...args: unknown[]) {
      mockCreateAuthClient(...args);
      return { setCredentials: mockSetCredentials };
    },
  },
  drive: mockCreateDrive,
}));

const { createGDriveClient } = await import('./gDriveClient.js');

describe('createGDriveClient', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it('uses the given credentials instead of those in the environment', () => {
    process.env = {
      ...originalEnv,
      GDRIVE_BES_CLIENT_ID: 'AMBIENT_ID',
      GDRIVE_BES_CLIENT_SECRET: 'AMBIENT_SECRET',
      GDRIVE_BES_CLIENT_REFRESH_TOKEN: 'AMBIENT_TOKEN',
    };

    const client = createGDriveClient({
      clientId: 'ANY_ID',
      clientSecret: 'ANY_SECRET',
      refreshToken: 'ANY_TOKEN',
    });

    expect(client).toBe(ANY_DRIVE);
    expect(mockCreateAuthClient).toHaveBeenCalledWith('ANY_ID', 'ANY_SECRET');
    expect(mockSetCredentials).toHaveBeenCalledWith({
      refresh_token: 'ANY_TOKEN',
    });
  });
});
