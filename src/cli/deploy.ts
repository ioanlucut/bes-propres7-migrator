import { createGDriveClient } from '../gDriveClient.js';
import { runDeploy } from './runDeploy.js';
import { toSafeErrorMessage } from './safeErrorMessage.js';

try {
  await runDeploy({
    args: process.argv.slice(2),
    env: process.env,
    createDriveClient: createGDriveClient,
  });
} catch (error) {
  console.error(toSafeErrorMessage(error));
  process.exitCode = 1;
}
