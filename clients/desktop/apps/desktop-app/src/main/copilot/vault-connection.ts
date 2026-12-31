import type { CopilotRecipientHandle } from '@canopy/desktop-shared/node/copilot/recipient-handle';
import type {
  CopilotGrantResult,
  CopilotVaultGrant,
} from '@canopy/core-runtime/node/vault';
import {
  createCopilotConsumerHandle,
  copilotVaultFieldsCovered,
  type CopilotConsumerPort,
} from '@canopy/desktop-shared/node/copilot/consumer-transport';
import type { CopilotConnectionBackend } from './connection-proxy';
import {
  COPILOT_VAULT_OPEN_FIELDS,
  CopilotVaultUnavailableError,
} from './connection-proxy';
import {
  authorizeCopilotDevice,
  copilotInstallationStatus,
} from './legacy-connection';
import { readCopilotSelectionPreferences } from './selection-receipt';
import { atCopilotSetupStep } from '@canopy/desktop-shared/node/copilot/setup-step';
import {
  CopilotPolicyError,
  copilotAccessCheckFailedError,
  copilotAccessRefusedError,
  copilotPolicyBlockedError,
  copilotSetupInProgressError,
} from './service-errors';
import { CopilotSignInExpiredError } from './credential-broker';
import { initCopilotModels } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { notifyCopilotUsageChanged } from './usage-events';
import {
  beginCopilotAvailabilityProbe,
  invalidateCopilotRuntimeAvailability,
} from './runtime-availability';
import type { CopilotConnectionStatus } from '@canopy/desktop-shared/types/copilot-connection';

type PendingOperation = Extract<
  CopilotGrantResult,
  { kind: 'pending' }
>['operation'];
type PendingEntry =
  | 'connect'
  | 'disconnect'
  | 'change-account'
  | 'setup-cancel'
  | 'status'
  | 'startup'
  | 'open';
type PendingPath = 'resume' | 'remove' | 'cancel' | 'read' | 'unavailable';
export const COPILOT_VAULT_PENDING_PATHS = {
  create: {
    connect: 'resume',
    disconnect: 'cancel',
    'change-account': 'cancel',
    'setup-cancel': 'cancel',
    status: 'read',
    startup: 'read',
    open: 'unavailable',
  },
  refresh: {
    connect: 'resume',
    disconnect: 'remove',
    'change-account': 'remove',
    'setup-cancel': 'unavailable',
    status: 'read',
    startup: 'read',
    open: 'unavailable',
  },
  replace: {
    connect: 'resume',
    disconnect: 'remove',
    'change-account': 'remove',
    'setup-cancel': 'unavailable',
    status: 'read',
    startup: 'read',
    open: 'unavailable',
  },
  delete: {
    connect: 'resume',
    disconnect: 'resume',
    'change-account': 'resume',
    'setup-cancel': 'unavailable',
    status: 'read',
    startup: 'read',
    open: 'unavailable',
  },
  remove: {
    connect: 'resume',
    disconnect: 'resume',
    'change-account': 'resume',
    'setup-cancel': 'unavailable',
    status: 'read',
    startup: 'read',
    open: 'unavailable',
  },
} satisfies Record<PendingOperation['kind'], Record<PendingEntry, PendingPath>>;

function pendingPath(
  operation: PendingOperation,
  entry: PendingEntry,
): PendingPath {
  const row = COPILOT_VAULT_PENDING_PATHS[operation.kind];
  if (
    !Object.prototype.hasOwnProperty.call(
      COPILOT_VAULT_PENDING_PATHS,
      operation.kind,
    ) ||
    !row ||
    (operation.origin !== 'setup' && operation.origin !== 'import')
  )
    throw new CopilotVaultUnavailableError();
  return row[entry];
}

export interface CopilotVaultConnectionPort extends CopilotConsumerPort {
  admitSetup(): Promise<void>;
  status(): Promise<CopilotGrantResult>;
  demand(): Promise<CopilotGrantResult>;
  recoverRuntimeReceipts(): Promise<void>;
  removePending(operationId: string): Promise<CopilotGrantResult>;
  setup(
    grant: CopilotVaultGrant,
    expectedGeneration: string | null,
    signal: AbortSignal,
  ): Promise<
    (
      | CopilotGrantResult
      | { kind: 'probe-failed'; reason: 'policy' | 'network' | 'no-access' }
    ) & { readonly setupOperationId?: string }
  >;
  resume(operationId: string): Promise<CopilotGrantResult>;
  cancel(operationId: string): Promise<CopilotGrantResult>;
  remove(epoch: string): Promise<CopilotGrantResult>;
  revoke(): void;
  reopen(): void;
  close(): void;
  quiesce(): Promise<void>;
}
type SetupOutcome = Awaited<ReturnType<CopilotVaultConnectionPort['setup']>>;
type SetupCancelPath = 'remove' | 'pending' | 'cancel-owned' | 'settled';
export const COPILOT_VAULT_SETUP_CANCEL_PATHS = {
  ready: 'remove',
  pending: 'pending',
  blocked: 'cancel-owned',
  'probe-failed': 'cancel-owned',
  delivered: 'cancel-owned',
  removed: 'settled',
} satisfies Record<SetupOutcome['kind'], SetupCancelPath>;

export async function admitFirstCopilotVaultSetup(options: {
  port: CopilotVaultConnectionPort | undefined;
  legacyCredential(): Promise<{ status: string }>;
}): Promise<boolean> {
  const { port } = options;
  if (!port) return false;
  try {
    if ((await options.legacyCredential()).status !== 'absent') return false;
    await port.admitSetup();
    const state = await port.status();
    return state.kind === 'blocked' && state.reason === 'absent';
  } catch {
    return false;
  }
}

export function createCopilotVaultConnection(options: {
  port: CopilotVaultConnectionPort;
  authorize?: typeof authorizeCopilotDevice;
  installation?: typeof copilotInstallationStatus;
  preferences?: typeof readCopilotSelectionPreferences;
}): CopilotConnectionBackend {
  const { port } = options;
  let generation = 0;
  let closed = false;
  let shutdown: Promise<void> | undefined;
  let settingUp = false;
  const handles = new Set<ReturnType<typeof createCopilotConsumerHandle>>();
  function admit(): void {
    if (closed) throw new CopilotVaultUnavailableError();
  }
  async function status(onDemand = false): Promise<CopilotConnectionStatus> {
    const publish = beginCopilotAvailabilityProbe();
    const epoch = generation;
    try {
      admit();
      const base = await (options.installation ?? copilotInstallationStatus)();
      let state = await port.status();
      if (state.kind === 'pending') {
        pendingPath(state.operation, 'status');
        if (
          onDemand &&
          (state.operation.kind === 'refresh' ||
            state.operation.kind === 'replace')
        )
          state = await port.demand();
      }
      if (
        state.kind === 'blocked' &&
        state.reason !== 'absent' &&
        state.reason !== 'expired'
      )
        throw new CopilotVaultUnavailableError();
      const account =
        state.kind === 'ready'
          ? { host: state.head.account.host, login: state.head.account.login }
          : null;
      const enabled =
        !!account && !settingUp && !closed && epoch === generation;
      publish(base.supported && base.installed && enabled);
      return {
        ...base,
        enabled,
        phase: enabled ? 'connected' : 'idle',
        account: enabled ? account : null,
      };
    } catch (error) {
      publish(false);
      throw error;
    }
  }

  async function revoke(): Promise<void> {
    generation++;
    invalidateCopilotRuntimeAvailability();
    port.revoke();
    initCopilotModels([]);
    notifyCopilotUsageChanged(false);
    await Promise.allSettled([...handles].map((handle) => handle.close()));
    handles.clear();
  }
  async function open(
    input: Parameters<CopilotConnectionBackend['openManagedCopilotRuntime']>[0],
  ): Promise<CopilotRecipientHandle> {
    admit();
    input.signal.throwIfAborted();
    if (settingUp)
      throw new Error(
        'Copilot account setup is in progress. Try again when it finishes.',
      );
    const epoch = generation;
    let state = await port.status();
    if (state.kind === 'pending') {
      pendingPath(state.operation, 'open');
      if (
        state.operation.kind !== 'refresh' &&
        state.operation.kind !== 'replace'
      )
        throw new CopilotVaultUnavailableError();
      state = await port.demand();
    }
    if (
      state.kind === 'blocked' &&
      (state.reason === 'absent' || state.reason === 'expired')
    ) {
      if (state.reason === 'absent' && input.purpose === 'models')
        await port.admitSetup();
      throw new CopilotSignInExpiredError();
    }
    if (state.kind !== 'ready' || epoch !== generation)
      throw new CopilotVaultUnavailableError();
    if (!copilotVaultFieldsCovered(input, COPILOT_VAULT_OPEN_FIELDS))
      throw new CopilotVaultUnavailableError();
    port.reopen();
    const handle = createCopilotConsumerHandle({
      port,
      account: {
        host: state.head.account.host,
        login: state.head.account.login,
      },
      generation: epoch,
      purpose:
        input.purpose === 'models'
          ? 'models'
          : input.purpose === 'quota'
            ? 'quota'
            : 'session',
      launch: {
        owner: { ...input.owner },
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.workspaceId === undefined
          ? {}
          : { workspaceId: input.workspaceId }),
        ...(input.executionKind === undefined
          ? {}
          : { executionKind: input.executionKind }),
        ...(input.restrictedEnvironment === undefined
          ? {}
          : { restrictedEnvironment: input.restrictedEnvironment }),
        ...(input.environment === undefined
          ? {}
          : { environment: { ...input.environment } }),
      },
      signal: input.signal,
      current: () => !closed && !settingUp && epoch === generation,
      reportTurnFailure: (failure) =>
        logMainProcessWarn('[copilot] A message failed', failure),
    });
    handles.add(handle);
    return {
      ...handle,
      runTurn: async (request) => {
        try {
          return await handle.runTurn(request);
        } finally {
          handles.delete(handle);
        }
      },
      close: async (): Promise<void> => {
        handles.delete(handle);
        await handle.close();
      },
    };
  }
  async function cancelSetup(state: SetupOutcome): Promise<void> {
    const path: SetupCancelPath = COPILOT_VAULT_SETUP_CANCEL_PATHS[state.kind];
    if (
      !Object.prototype.hasOwnProperty.call(
        COPILOT_VAULT_SETUP_CANCEL_PATHS,
        state.kind,
      )
    )
      throw new CopilotVaultUnavailableError();
    if (path === 'remove' && state.kind === 'ready')
      await port.remove(state.head.epoch);
    else if (path === 'pending' && state.kind === 'pending') {
      if (pendingPath(state.operation, 'setup-cancel') !== 'cancel')
        throw new CopilotVaultUnavailableError();
      await port.cancel(state.operationId);
    } else if (path === 'cancel-owned' && state.setupOperationId) {
      const current = await port.status();
      if (
        current.kind === 'ready' &&
        current.head.operationId === state.setupOperationId
      )
        await port.remove(current.head.epoch);
      else await port.cancel(state.setupOperationId);
    }
  }
  async function disconnect(
    entry: 'disconnect' | 'change-account' = 'disconnect',
  ): Promise<void> {
    admit();
    await revoke();
    const state = await port.status();
    let result =
      state.kind === 'ready'
        ? await port.remove(state.head.epoch)
        : state.kind === 'pending'
          ? pendingPath(state.operation, entry) === 'cancel'
            ? await port.cancel(state.operationId)
            : pendingPath(state.operation, entry) === 'remove'
              ? await port.removePending(state.operationId)
              : await port.resume(state.operationId)
          : state;
    if (result.kind === 'ready') result = await port.remove(result.head.epoch);
    if (
      result.kind !== 'removed' &&
      !(result.kind === 'blocked' && result.reason === 'absent')
    )
      throw new CopilotVaultUnavailableError();
  }
  async function admitAccountChange(signal: AbortSignal): Promise<void> {
    admit();
    signal.throwIfAborted();
    if (settingUp) throw copilotSetupInProgressError();
    await port.admitSetup();
    signal.throwIfAborted();
  }
  return {
    copilotConnectionStatus: () => status(),
    openManagedCopilotRuntime: open,
    admitCopilotAccountChange: admitAccountChange,
    async connectCopilot(signal, progress, changeAccount = false) {
      if (changeAccount) await admitAccountChange(signal);
      admit();
      signal.throwIfAborted();
      if (settingUp) throw copilotSetupInProgressError();
      settingUp = true;
      let ownedSetup: SetupOutcome | undefined;
      try {
        if (changeAccount) {
          await disconnect('change-account');
          signal.throwIfAborted();
          admit();
        }
        await revoke();
        let state = await port.status();
        if (state.kind === 'pending') {
          pendingPath(state.operation, 'connect');
          const recoverable =
            state.operation.kind === 'refresh' ||
            state.operation.kind === 'replace';
          state = await port.resume(state.operationId);
          if (state.kind === 'blocked' && recoverable)
            state = await port.demand();
          if (state.kind === 'removed') state = await port.status();
        }
        if (state.kind !== 'ready') {
          if (state.kind !== 'blocked' || state.reason !== 'absent')
            throw new CopilotVaultUnavailableError();
          await port.admitSetup();
          signal.throwIfAborted();
          const preferences = await (
            options.preferences ?? readCopilotSelectionPreferences
          )();
          const grant = await (options.authorize ?? authorizeCopilotDevice)(
            signal,
            progress,
          );
          signal.throwIfAborted();
          const result = await atCopilotSetupStep(
            'copilot-access-and-save',
            () =>
              port.setup(
                grant,
                preferences.copilotVaultSelection?.pinGeneration ?? null,
                signal,
              ),
          );
          ownedSetup = result;
          signal.throwIfAborted();
          if (result.kind === 'probe-failed') {
            if (result.reason === 'policy')
              throw copilotPolicyBlockedError(new CopilotPolicyError());
            throw result.reason === 'network'
              ? copilotAccessCheckFailedError(undefined, true)
              : copilotAccessRefusedError(undefined, false);
          }
          state = result;
        }
        signal.throwIfAborted();
        if (state.kind !== 'ready') throw new CopilotVaultUnavailableError();
        settingUp = false;
        generation++;
        port.reopen();
        const connected = await status(true);
        signal.throwIfAborted();
        progress(connected);
        return connected;
      } catch (error) {
        if (signal.aborted) {
          if (ownedSetup) {
            await revoke();
            await cancelSetup(ownedSetup);
          }
          signal.throwIfAborted();
        }
        throw error;
      } finally {
        settingUp = false;
        notifyCopilotUsageChanged(true);
      }
    },
    disconnectCopilot: disconnect,
    async listCopilotModels(signal) {
      const runtime = await open({
        signal,
        purpose: 'models',
        owner: { kind: 'discovery', id: 'copilot-models' },
      });
      try {
        const models = await runtime.listModels(signal);
        initCopilotModels(models);
        return models;
      } finally {
        await runtime.close();
      }
    },
    async readCopilotAccountUsage(signal) {
      const runtime = await open({
        signal,
        purpose: 'quota',
        owner: { kind: 'discovery', id: 'copilot-quota' },
      });
      try {
        if (!runtime.account)
          throw new Error('Connect Copilot to see account usage.');
        const response = await runtime.getQuota(signal);
        return {
          account: runtime.account,
          limits: Object.entries(response.quotaSnapshots)
            .slice(0, 16)
            .flatMap(([id, quota]) =>
              !quota || !/^[a-z_]{1,64}$/.test(id)
                ? []
                : [
                    {
                      id,
                      label:
                        id === 'premium_interactions'
                          ? 'Premium requests'
                          : id === 'chat'
                            ? 'Chat'
                            : id === 'completions'
                              ? 'Completions'
                              : id.replace(/_/g, ' '),
                      unlimited: quota.isUnlimitedEntitlement === true,
                      ...(Number.isFinite(quota.remainingPercentage) &&
                      quota.remainingPercentage >= 0 &&
                      quota.remainingPercentage <= 100
                        ? { usedPercent: 100 - quota.remainingPercentage }
                        : {}),
                      ...(quota.resetDate &&
                      Number.isFinite(Date.parse(quota.resetDate))
                        ? { resetsAt: new Date(quota.resetDate).toISOString() }
                        : {}),
                    },
                  ],
            ),
        };
      } finally {
        await runtime.close();
      }
    },
    revokeCopilotRuntimes: revoke,
    recoverCopilotAtStartup: async () => {
      admit();
      await port.recoverRuntimeReceipts();
      admit();
      const state = await port.status();
      if (state.kind === 'pending') pendingPath(state.operation, 'startup');
    },
    shutdownCopilotRuntimes: () => {
      if (shutdown) return shutdown;
      closed = true;
      const draining = port.quiesce();
      port.close();
      shutdown = Promise.allSettled([draining, revoke()]).then(() => undefined);
      return shutdown;
    },
  };
}
