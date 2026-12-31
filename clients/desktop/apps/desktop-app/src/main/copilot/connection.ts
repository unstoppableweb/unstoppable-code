import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import * as legacy from './legacy-connection';
import { readCopilotSelectionPreferences } from './selection-receipt';
import {
  beginCopilotMigrationBarrier,
  readCopilotCredential,
} from './grant-authority';
import { logMainProcessInfo } from '../lib/main-process-logging';
import {
  copilotSeedHandoffPaused,
  copilotSeedHandoffRunning,
  createCopilotSeedHandoff,
  installCopilotSeedHandoff,
} from './seed-handoff';
import { copilotVaultConnectionSelected } from './daemon-copilot-vault-route';
import { getCopilotVaultDaemonPort } from './daemon-copilot-vault-access';
import {
  admitFirstCopilotVaultSetup,
  createCopilotVaultConnection,
  type CopilotVaultConnectionPort,
} from './vault-connection';
import { syncPreferencesFromAuthority } from '../lib/preferences-store';
import {
  createCopilotConnectionProxy,
  CopilotVaultUnavailableError,
  type CopilotConnectionBackend,
} from './connection-proxy';

let vault: CopilotConnectionBackend | undefined;
let vaultPort: CopilotVaultConnectionPort | undefined;
export function bindCopilotVaultConnection(
  backend: CopilotConnectionBackend,
): void {
  if (vault) throw new Error('Copilot authority is already composed.');
  vault = backend;
}
export function installCopilotVaultConnection(): void {
  if (vault || !copilotVaultConnectionSelected(hostOperatingSystem())) return;
  const port = getCopilotVaultDaemonPort();
  bindCopilotVaultConnection(createCopilotVaultConnection({ port }));
  vaultPort = port;
  installCopilotSeedHandoff(
    createCopilotSeedHandoff({
      port,
      readSelection: readCopilotSelectionPreferences,
      syncPreferences: syncPreferencesFromAuthority,
      beginBarrier: beginCopilotMigrationBarrier,
      activity: proxy,
      log: logMainProcessInfo,
    }),
  );
}
const proxy = createCopilotConnectionProxy({
  legacy,
  selected: async () => {
    await copilotSeedHandoffPaused();
    return (
      (await readCopilotSelectionPreferences()).copilotVaultSelection !==
      undefined
    );
  },
  moving: copilotSeedHandoffRunning,
  vault: () => {
    if (!vault) throw new CopilotVaultUnavailableError();
    return vault;
  },
  shutdownVault: () => vault?.shutdownCopilotRuntimes() ?? Promise.resolve(),
  firstVaultSetup: {
    admit: () =>
      admitFirstCopilotVaultSetup({
        port: vaultPort,
        legacyCredential: readCopilotCredential,
      }),
    settle: syncPreferencesFromAuthority,
  },
});
export const {
  copilotConnectionStatus,
  openManagedCopilotRuntime,
  connectCopilot,
  disconnectCopilot,
  readCopilotAccount,
  lendCopilotSignIn,
  checkCopilotSignIn,
  holdCopilotSignIn,
  listCopilotModels,
  assertCopilotModelAvailable,
  readCopilotAccountUsage,
  getCopilotAccountGeneration,
  assertCopilotConnectionGeneration,
  revokeCopilotRuntimes,
  recoverCopilotAtStartup,
  shutdownCopilotRuntimes,
} = proxy;
export function resetCopilotShutdownForTests(): void {
  legacy.resetCopilotShutdownForTests();
  proxy.resetCopilotShutdownForTests();
}
