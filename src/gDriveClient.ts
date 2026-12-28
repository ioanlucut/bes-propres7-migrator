import { auth, drive } from '@googleapis/drive';

export type GDriveCredentials = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
};

export const createGDriveClient = ({
  clientId,
  clientSecret,
  refreshToken,
}: GDriveCredentials) => {
  const oAuth2Client = new auth.OAuth2(clientId, clientSecret);

  oAuth2Client.setCredentials({ refresh_token: refreshToken });

  return drive({ version: 'v3', auth: oAuth2Client });
};
