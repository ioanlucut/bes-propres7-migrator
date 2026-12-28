import { createGDriveClient } from '../gDriveClient.js';
import { runDeploy } from './runDeploy.js';

try {
  await runDeploy({
    args: process.argv.slice(2),
    env: process.env,
    createDriveClient: createGDriveClient,
  });
} catch (error) {
  // Only the message, because a Drive error object can hold credentials.
  console.error(error instanceof Error ? error.message : 'Unknown error.');
  process.exitCode = 1;
}
