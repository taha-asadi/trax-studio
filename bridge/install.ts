/** Explicit developer setup. Does not start, stop, activate, or otherwise control Ableton. */
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { installBridge, rollbackBridgeInstall } from '../src/bridge/setup';
import type { BridgeInstallReceipt } from '../src/bridge/types';
const [action, target] = process.argv.slice(2);
if (action === 'install' && target) {
  const receipt = await installBridge({
    sourceDirectory: await realpath(resolve('bridge/TRAX_Companion_v1')),
    userLibraryPath: await realpath(target),
    backupDirectory: await realpath(resolve('artifacts')),
  });
  console.log(
    JSON.stringify(
      {
        installed: true,
        activated: false,
        receipt: receipt.manifestPath,
        target: receipt.targetDirectory,
        priorExisted: receipt.priorExisted,
      },
      null,
      2,
    ),
  );
} else if (action === 'rollback' && target) {
  const receipt = JSON.parse(await readFile(target, 'utf8')) as BridgeInstallReceipt;
  await rollbackBridgeInstall(receipt);
  console.log(
    'The verified first-party script installation was rolled back. Live was not controlled.',
  );
} else {
  console.error(
    'Usage: npx tsx bridge/install.ts install <confirmed-user-library> | rollback <install-receipt.json>',
  );
  process.exitCode = 1;
}
