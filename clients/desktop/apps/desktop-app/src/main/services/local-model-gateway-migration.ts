import { app, BrowserWindow } from 'electron';
import { z } from 'zod';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  personalAiGatewayConfigSchema,
  type PersonalAiGatewayConfig,
} from '@canopy/protocol/model-gateway';
import {
  SettingsOperationError,
  type SettingsErrorPayload,
} from '@canopy/protocol/settings';
import {
  IPC_CHANNELS,
  type LocalModelGatewayMigrationChoice,
  type LocalModelGatewayMigrationDecision,
} from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { readGatewayChoiceOnDaemon } from '../canopy-runtime/daemon-local-model-gateway-route';
import { getFeatureFlagService } from '../feature-flags';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import type { AccountOrganizationSettingsService } from './account-organization-settings';
import {
  adoptDeviceModelGatewayCredentialInDaemon,
  recordDeviceModelGatewayChoiceInDaemon,
} from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import {
  readModelGatewayDeviceSnapshot,
  subscribeModelGatewayDeviceChanges,
  withLegacyGatewayErrors,
} from '../canopy-runtime/model-gateway-custody-callers';
import { sendToAllWindows, sendToWindow } from '../lib/window-send';
import { refreshLocalModelGatewayPolicy } from './org-enforced-settings';

const readDeviceGateway = (): Promise<PersonalAiGatewayConfig | null> =>
  readModelGatewayDeviceSnapshot().then((device) => device.gateway);

const readDeviceGatewaySnapshot = readModelGatewayDeviceSnapshot;

const readKeptAccountChoice = async (
  accountId: string,
): Promise<string | null> =>
  (await readModelGatewayDeviceSnapshot(accountId)).keptAccountRevision ?? null;

const recordConflictNotice = async (
  accountId: string,
  revision: string,
): Promise<boolean> =>
  (
    await withLegacyGatewayErrors(() =>
      recordDeviceModelGatewayChoiceInDaemon({
        choice: 'conflictNotice',
        accountId,
        revision,
      }),
    )
  ).recorded;

const recordKeptAccountChoice = async (
  accountId: string,
  revision: string,
): Promise<void> => {
  await withLegacyGatewayErrors(() =>
    recordDeviceModelGatewayChoiceInDaemon({
      choice: 'keptAccount',
      accountId,
      revision,
    }),
  );
};

const subscribeDeviceGatewayChanges = (listener: () => void): (() => void) =>
  subscribeModelGatewayDeviceChanges(listener);

async function adoptDeviceGateway(
  account: { accountId: string; personalOrganizationId: string },
  local: PersonalAiGatewayConfig,
  baseUrl: string,
): Promise<{
  key: 'adopted' | 'exists' | 'no-key' | 'unauthorized';
  deviceKept: boolean;
}> {
  const adopted = await withLegacyGatewayErrors(() =>
    adoptDeviceModelGatewayCredentialInDaemon({
      expectedAccountId: account.accountId,
      accountId: account.accountId,
      organizationId: account.personalOrganizationId,
      baseUrl,
      deviceRevision: local.revision,
    }),
  );
  const key = adopted.key === 'noKey' ? 'no-key' : adopted.key;
  return {
    key,
    deviceKept:
      (key === 'adopted' || key === 'exists') && !adopted.deviceCleared,
  };
}

const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

function migrationRetryDelay(attempt: number): number {
  return Math.min(2_000 * 2 ** attempt, 5 * 60_000);
}

const migrationRestarts = new Set<() => void>();

function restartMigrations(): void {
  for (const restart of migrationRestarts) restart();
}

type ReconcileOutcome = 'done' | 'idle' | 'retry' | 'no_window';

class HostedGatewayError extends Error {
  constructor(readonly payload: SettingsErrorPayload) {
    super(payload.message ?? payload.code);
    this.name = 'HostedGatewayError';
  }
}

function retryable(payload: SettingsErrorPayload): boolean {
  return (
    payload.code === 'not_found' ||
    payload.code === 'offline' ||
    payload.code === 'expired' ||
    payload.code === 'uncertain' ||
    payload.serverCode === 'stale_scope'
  );
}

interface MigrationAccount {
  accountId: string;
  personalOrganizationId: string;
}

function migrationAccount(
  entry: Pick<
    CanopyCloudAccountEntry,
    'account' | 'personalOrganizationId' | 'authMode' | 'credentialSource'
  > | null,
): MigrationAccount | null {
  const accountId = entry?.account?.id.trim();
  const personalOrganizationId = normalizeUuid(entry?.personalOrganizationId);
  if (!entry || isGuestAccount(entry) || !accountId || !personalOrganizationId)
    return null;
  return { accountId, personalOrganizationId };
}

async function currentMigrationAccount(): Promise<MigrationAccount | null> {
  const read = await readCanopyCloudAccountWithStatus();
  return read.status === 'ok' ? migrationAccount(read.entry) : null;
}

async function settingsService(): Promise<AccountOrganizationSettingsService> {
  return (
    await import('./account-organization-settings-host')
  ).getAccountOrganizationSettingsService();
}

async function readHostedGateway(
  account: MigrationAccount,
): Promise<PersonalAiGatewayConfig | null> {
  const service = await settingsService();
  const response = await service.read({
    accountId: account.accountId,
    operation: 'account.settings.ai-gateway.read',
    input: {},
  });
  if (!response.ok) throw new HostedGatewayError(response.error);
  return z
    .object({ gateway: personalAiGatewayConfigSchema.nullable() })
    .parse(response.result).gateway;
}

async function writeHostedGateway(
  account: MigrationAccount,
  local: PersonalAiGatewayConfig,
  expectedRevision: string,
): Promise<{ ok: true } | { ok: false; error: SettingsErrorPayload }> {
  const service = await settingsService();
  const snapshot = await readDeviceGatewaySnapshot();
  const kind =
    snapshot.gateway?.revision === local.revision ? snapshot.gatewayKind : null;
  const response = await service.write({
    accountId: account.accountId,
    operation: 'account.settings.ai-gateway.update',
    input: {
      expectedOrganizationId: account.personalOrganizationId,
      expectedRevision,
      displayName: local.displayName,
      baseUrl: local.baseUrl,
      ...(kind ? { kind } : {}),
      models: local.models,
      enabled: local.enabled,
      onlyThisGateway: local.onlyThisGateway,
      promptCachePassthrough: local.promptCachePassthrough,
    },
  });
  return response.ok ? { ok: true } : { ok: false, error: response.error };
}

function sameAccount(a: MigrationAccount | null, b: MigrationAccount): boolean {
  return (
    a?.accountId === b.accountId &&
    a.personalOrganizationId === b.personalOrganizationId
  );
}

const failureOutcome = (payload: SettingsErrorPayload): ReconcileOutcome =>
  retryable(payload) ? 'retry' : 'done';

async function readHostedForMigration(
  account: MigrationAccount,
): Promise<
  { hosted: PersonalAiGatewayConfig | null } | { outcome: ReconcileOutcome }
> {
  try {
    return { hosted: await readHostedGateway(account) };
  } catch (error) {
    return {
      outcome:
        error instanceof HostedGatewayError
          ? failureOutcome(error.payload)
          : 'retry',
    };
  }
}

async function reportConflict(
  account: MigrationAccount,
  local: PersonalAiGatewayConfig,
): Promise<ReconcileOutcome> {
  if ((await readKeptAccountChoice(account.accountId)) === local.revision)
    return 'done';
  const window =
    BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!window) return 'no_window';
  if (await recordConflictNotice(account.accountId, local.revision))
    sendToWindow(window, IPC_CHANNELS.localModelGatewayMigrationConflict);
  return 'done';
}

async function finishMove(
  account: MigrationAccount,
  local: PersonalAiGatewayConfig,
  baseUrl: string,
): Promise<ReconcileOutcome> {
  if (!sameAccount(await currentMigrationAccount(), account)) return 'idle';
  const adopted = await adoptDeviceGateway(account, local, baseUrl);
  if (adopted.key === 'unauthorized') return 'retry';
  if (adopted.key === 'adopted') {
    const { afterModelGatewayCredentialChanged } =
      await import('../ipc/settings');
    await afterModelGatewayCredentialChanged(account.personalOrganizationId);
    sendToAllWindows(
      IPC_CHANNELS.modelGatewayCredentialChanged,
      account.personalOrganizationId,
    );
  }
  return adopted.deviceKept ? 'retry' : 'done';
}

const sameEndpoint = (
  hosted: PersonalAiGatewayConfig | null,
  baseUrl: string,
): boolean =>
  normalizeModelGatewayBaseUrl(hosted?.baseUrl) ===
  normalizeModelGatewayBaseUrl(baseUrl);

async function reconcileOnce(
  account: MigrationAccount,
  local: PersonalAiGatewayConfig,
  baseUrl: string,
): Promise<ReconcileOutcome | 'again'> {
  const read = await readHostedForMigration(account);
  if ('outcome' in read) return read.outcome;
  if (!sameAccount(await currentMigrationAccount(), account)) return 'idle';
  const hosted = read.hosted;
  if (sameEndpoint(hosted, baseUrl)) return finishMove(account, local, baseUrl);
  if (hosted?.baseUrl) return reportConflict(account, local);
  const written = await writeHostedGateway(
    account,
    local,
    hosted?.revision ?? 'absent',
  );
  if (written.ok) return finishMove(account, local, baseUrl);
  return written.error.serverCode === 'stale_revision'
    ? 'again'
    : failureOutcome(written.error);
}

async function reconcileLocalModelGateway(): Promise<ReconcileOutcome> {
  const local = await readDeviceGateway();
  const baseUrl = local?.baseUrl;
  if (!local || !baseUrl) return 'idle';
  const account = await currentMigrationAccount();
  if (!account) return 'idle';
  const first = await reconcileOnce(account, local, baseUrl);
  if (first !== 'again') return first;
  const second = await reconcileOnce(account, local, baseUrl);
  return second === 'again' ? 'retry' : second;
}

export async function readLocalModelGatewayMigrationChoice(): Promise<LocalModelGatewayMigrationChoice | null> {
  let changed = false;
  const unsubscribe = subscribeCanopyCloudAccountChanges(() => {
    changed = true;
  });
  try {
    const account = await currentMigrationAccount();
    const eligibility = await readGatewayChoiceOnDaemon({
      accountId: account?.accountId ?? null,
    });
    if (changed || !account || !eligibility.needsHosted) return null;
    const read = await readHostedForMigration(account);
    if (changed || 'outcome' in read) return null;
    const hosted = read.hosted;
    if (
      hosted &&
      normalizeUuid(hosted.organizationId) !== account.personalOrganizationId
    )
      return null;
    const { choice } = await readGatewayChoiceOnDaemon({
      accountId: account.accountId,
      hosted: hosted?.baseUrl
        ? {
            baseUrl: hosted.baseUrl,
            displayName: hosted.displayName,
            revision: hosted.revision,
          }
        : null,
    });
    const current = await currentMigrationAccount();
    return !changed && sameAccount(current, account) ? choice : null;
  } finally {
    unsubscribe();
  }
}

async function replaceAccountGatewayWithDevice(
  account: MigrationAccount,
  local: PersonalAiGatewayConfig,
  baseUrl: string,
  accountRevision: string,
): Promise<void> {
  const written = await writeHostedGateway(account, local, accountRevision);
  if (!written.ok) {
    restartMigrations();
    throw new SettingsOperationError(written.error);
  }
  const moved = await finishMove(account, local, baseUrl).catch(
    (): ReconcileOutcome => 'retry',
  );
  if (moved !== 'done') restartMigrations();
}

export async function chooseLocalModelGatewayMigration(
  decision: LocalModelGatewayMigrationDecision,
  accountRevision: string,
): Promise<void> {
  const local = await readDeviceGateway();
  const account = await currentMigrationAccount();
  if (!local?.baseUrl || !account)
    throw new SettingsOperationError({ code: 'not_found' });
  if (decision === 'account') {
    await recordKeptAccountChoice(account.accountId, local.revision);
    return;
  }
  await replaceAccountGatewayWithDevice(
    account,
    local,
    local.baseUrl,
    accountRevision,
  );
}

export function startLocalModelGatewayPolicySync(): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  const apply = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = null;
    await refreshLocalModelGatewayPolicy();
    sendToAllWindows(IPC_CHANNELS.localModelGatewayChanged);
    const readable = await readDeviceGateway().then(
      () => true,
      () => false,
    );
    if (readable || disposed) {
      attempt = 0;
      return;
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    attempt += 1;
    timer = setTimeout(() => {
      timer = null;
      void apply();
    }, delay);
    timer.unref?.();
  };
  const unsubscribe = subscribeDeviceGatewayChanges(() => {
    attempt = 0;
    void apply();
  });
  void apply();
  return (): void => {
    disposed = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
  };
}

export function startLocalModelGatewayMigration(): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let running = false;
  let rerun = false;
  let settled: string | null = null;
  let stopWindowWait: (() => void) | null = null;

  const waitForWindow = (): void => {
    if (disposed || stopWindowWait) return;
    const onWindow = (_event: unknown, window: BrowserWindow): void => {
      stopWindowWait?.();
      stopWindowWait = null;
      window.webContents.once('did-finish-load', () => {
        armRun(0);
      });
    };
    app.on('browser-window-created', onWindow);
    stopWindowWait = (): void => {
      app.removeListener('browser-window-created', onWindow);
    };
  };

  const armRun = (delayMs: number): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delayMs);
    timer.unref?.();
  };

  const settledKey = async (): Promise<string | null> => {
    const [account, local] = await Promise.all([
      currentMigrationAccount(),
      readDeviceGateway(),
    ]);
    return account && local?.baseUrl
      ? `${account.accountId}/${account.personalOrganizationId}/${local.revision}`
      : null;
  };

  const run = async (): Promise<void> => {
    if (disposed) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      const key = await settledKey();
      if (key === null || key === settled) return;
      const outcome = await reconcileLocalModelGateway().catch(
        (): ReconcileOutcome => 'retry',
      );
      if (outcome === 'retry') {
        armRun(migrationRetryDelay(attempt));
        attempt += 1;
        return;
      }
      attempt = 0;
      if (outcome === 'no_window') waitForWindow();
      if (outcome === 'done') settled = key;
    } catch {
    } finally {
      running = false;
      if (rerun) {
        rerun = false;
        void run();
      }
    }
  };

  const restart = (): void => {
    attempt = 0;
    armRun(0);
  };
  const restartUnsettled = (): void => {
    settled = null;
    restart();
  };
  migrationRestarts.add(restartUnsettled);
  const stopAccount = subscribeCanopyCloudAccountChanges(restart);
  const stopLocal = subscribeDeviceGatewayChanges(restart);
  const stopFlags = getFeatureFlagService().onSnapshotChanged(() => {
    if (attempt > 0) armRun(0);
  });
  armRun(0);

  return (): void => {
    disposed = true;
    if (timer) clearTimeout(timer);
    migrationRestarts.delete(restartUnsettled);
    stopWindowWait?.();
    stopWindowWait = null;
    stopAccount();
    stopLocal();
    stopFlags();
  };
}
