import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { AccountProxySessionAccount } from '@canopy/desktop-shared/types/account-proxy';
import {
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS,
  type CanopyCallerDescriptor,
  type CoreIntegrationAccountProxySessionAccount,
  type CoreIntegrationAccountProxySessionAccountsListParams,
  type CoreIntegrationAccountProxySessionAccountsListResult,
  type CoreIntegrationAccountProxySessionAccountsRecordParams,
  type CoreIntegrationAccountProxySessionAccountsRecordResult,
} from '@canopy/protocol/canopy-core';
import {
  getAccountProxySessionSnapshot,
  registerAccountProxySessionRecordSink,
  type AccountProxyAccountLookup,
  type AccountProxyRecordedSessionResponse,
} from '../account-proxy/attribution';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_ACCOUNT_PROXY_SESSION_ACCOUNTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALL_TIMEOUT_MS = 10_000;

const MAX_PENDING_RECORDS = 500;
const UNADDRESSABLE_SESSION_PREFIX = 'ephemeral:';

export interface AccountProxySessionAccountsDaemonClient {
  query(
    method: 'core.integration.accountProxy.sessionAccounts.list',
    params: CoreIntegrationAccountProxySessionAccountsListParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreIntegrationAccountProxySessionAccountsListResult>;
  instruction(
    method: 'core.integration.accountProxy.sessionAccounts.record',
    params: CoreIntegrationAccountProxySessionAccountsRecordParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreIntegrationAccountProxySessionAccountsRecordResult>;
}

export interface AccountProxySessionAccountsDaemonRoute {
  record(event: AccountProxyRecordedSessionResponse): void;
  list(
    sessionId: string,
    lookupAccount?: AccountProxyAccountLookup,
  ): Promise<AccountProxySessionAccount[]>;
  flush(): Promise<void>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonAccountProxySessionAccounts(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ACCOUNT_PROXY_SESSION_ACCOUNTS_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

function withinBound<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        new Error(
          'core-daemon did not answer the account proxy session accounts call in time.',
        ),
      );
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function runOnDefaultDaemon<T>(
  run: (
    client: AccountProxySessionAccountsDaemonClient,
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  if (!selectDaemonAccountProxySessionAccounts())
    throw new Error(
      'Account proxy session accounts are not routed to core-daemon here.',
    );
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALL_TIMEOUT_MS),
  ]);
  return withinBound(
    (async (): Promise<T> => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
        throw new Error('core-daemon serves another data root.');
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:account-proxy-session-accounts',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      return run(client, signal);
    })(),
    signal,
  );
}

function enrichAccounts(
  accounts: readonly CoreIntegrationAccountProxySessionAccount[],
  lookupAccount?: AccountProxyAccountLookup,
): AccountProxySessionAccount[] {
  return accounts.map((account) => {
    const facts = lookupAccount?.(account.authIndex, account.connectionId);
    return {
      connectionId: account.connectionId,
      authIndex: account.authIndex,
      requests: account.requests,
      current: account.current,
      label: facts?.label ?? account.label,
      provider: facts?.provider ?? account.provider,
    };
  });
}

export function createAccountProxySessionAccountsDaemonRoute(options: {
  readonly runOnDaemon: <T>(
    run: (
      client: AccountProxySessionAccountsDaemonClient,
      signal: AbortSignal,
    ) => Promise<T>,
  ) => Promise<T>;
}): AccountProxySessionAccountsDaemonRoute {
  const publisherId = randomUUID();

  let nextSeq = 0;
  let knownStoreInstanceId: string | null = null;
  const syncedVersionBySession = new Map<string, number>();
  const gappedSessions = new Set<string>();
  const replayCountBySession = new Map<string, number>();
  const inFlightSyncBySession = new Map<string, Promise<void>>();
  const pendingRecords: AccountProxyRecordedSessionResponse[] = [];
  let drainScheduled = false;

  let writeChain: Promise<void> = Promise.resolve();
  const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const markSyncedVersion = (sessionId: string, version: number): void => {
    syncedVersionBySession.delete(sessionId);
    syncedVersionBySession.set(sessionId, version);
    while (syncedVersionBySession.size > MAX_PENDING_RECORDS) {
      const oldest = syncedVersionBySession.keys().next().value;
      if (oldest === undefined) break;
      syncedVersionBySession.delete(oldest);
    }
  };

  const markGapped = (sessionId: string): void => {
    syncedVersionBySession.delete(sessionId);
    gappedSessions.delete(sessionId);
    gappedSessions.add(sessionId);
    while (gappedSessions.size > MAX_PENDING_RECORDS) {
      const oldest = gappedSessions.values().next().value;
      if (oldest === undefined) break;
      gappedSessions.delete(oldest);
    }
  };

  const bumpReplayCount = (sessionId: string): void => {
    const next = (replayCountBySession.get(sessionId) ?? 0) + 1;
    replayCountBySession.delete(sessionId);
    replayCountBySession.set(sessionId, next);
    while (replayCountBySession.size > MAX_PENDING_RECORDS) {
      const oldest = replayCountBySession.keys().next().value;
      if (oldest === undefined) break;
      replayCountBySession.delete(oldest);
    }
  };

  const observeStoreInstance = (storeInstanceId: string): boolean => {
    if (knownStoreInstanceId === null) {
      knownStoreInstanceId = storeInstanceId;
      return true;
    }
    if (knownStoreInstanceId !== storeInstanceId) {
      knownStoreInstanceId = storeInstanceId;
      syncedVersionBySession.clear();
      gappedSessions.clear();
      return false;
    }
    return true;
  };

  const needsSync = (sessionId: string): boolean => {
    if (sessionId.startsWith(UNADDRESSABLE_SESSION_PREFIX)) return false;
    const snapshot = getAccountProxySessionSnapshot(sessionId);
    if (snapshot === null || snapshot.accounts.length === 0) return false;
    const syncedVersion = syncedVersionBySession.get(sessionId) ?? 0;
    return gappedSessions.has(sessionId) || syncedVersion < snapshot.version;
  };

  const sendRecordLocked = async (
    event: AccountProxyRecordedSessionResponse,
  ): Promise<void> => {
    const seq = (nextSeq += 1);
    const result = await options.runOnDaemon((client, signal) =>
      client.instruction(
        'core.integration.accountProxy.sessionAccounts.record',
        {
          sessionId: event.sessionId,
          connectionId: event.connectionId,
          authIndex: event.authIndex,
          label: event.label,
          provider: event.provider,
          movesChat: event.movesChat,
          publisherId,
          seq,
        },
        { signal },
      ),
    );
    const sameInstance = observeStoreInstance(result.storeInstanceId);
    if (!sameInstance || !result.recorded) {
      markGapped(event.sessionId);
      return;
    }
    const previousSynced = syncedVersionBySession.get(event.sessionId) ?? 0;
    if (
      !gappedSessions.has(event.sessionId) &&
      event.sessionVersion === previousSynced + 1
    ) {
      markSyncedVersion(event.sessionId, event.sessionVersion);
    } else {
      markGapped(event.sessionId);
    }
  };

  const drainPendingLocked = async (): Promise<void> => {
    while (pendingRecords.length > 0) {
      const next = pendingRecords.shift();
      if (!next) break;
      if (next.sessionId.startsWith(UNADDRESSABLE_SESSION_PREFIX)) continue;
      if (
        !gappedSessions.has(next.sessionId) &&
        next.sessionVersion <= (syncedVersionBySession.get(next.sessionId) ?? 0)
      ) {
        continue;
      }
      try {
        await sendRecordLocked(next);
      } catch {
        markGapped(next.sessionId);
      }
    }
  };

  const scheduleDrain = (): void => {
    if (drainScheduled) return;
    drainScheduled = true;
    void withWriteLock(async () => {
      drainScheduled = false;
      await drainPendingLocked();
    }).finally(() => {
      if (pendingRecords.length > 0) scheduleDrain();
    });
  };

  const dropPendingUpToVersion = (
    sessionId: string,
    maxVersion: number,
  ): void => {
    for (let i = pendingRecords.length - 1; i >= 0; i -= 1) {
      const item = pendingRecords[i];
      if (
        item &&
        item.sessionId === sessionId &&
        item.sessionVersion <= maxVersion
      ) {
        pendingRecords.splice(i, 1);
      }
    }
  };

  const ensureSessionSynced = (sessionId: string): Promise<void> => {
    const existing = inFlightSyncBySession.get(sessionId);
    if (existing) return existing;
    const sync = withWriteLock(async () => {
      await drainPendingLocked();
      const snapshot = getAccountProxySessionSnapshot(sessionId);
      if (snapshot === null || snapshot.accounts.length === 0) return;
      const syncedVersion = syncedVersionBySession.get(sessionId) ?? 0;
      if (!gappedSessions.has(sessionId) && syncedVersion >= snapshot.version)
        return;

      dropPendingUpToVersion(sessionId, snapshot.version);

      const seq = (nextSeq += 1);
      const result = await options.runOnDaemon((client, signal) =>
        client.instruction(
          'core.integration.accountProxy.sessionAccounts.record',
          {
            sessionId,
            connectionId: snapshot.connectionId,
            replaceAccounts: snapshot.accounts.map((account) => ({
              authIndex: account.authIndex,
              label: account.label,
              provider: account.provider,
              requests: account.requests,
              current: account.authIndex === snapshot.lastAuthIndex,
            })),
            publisherId,
            seq,
          },
          { signal },
        ),
      );
      observeStoreInstance(result.storeInstanceId);
      if (!result.recorded) {
        markGapped(sessionId);
        throw new Error(
          'core-daemon did not record the account proxy session accounts snapshot.',
        );
      }
      gappedSessions.delete(sessionId);
      markSyncedVersion(sessionId, snapshot.version);
      bumpReplayCount(sessionId);
    }).finally(() => {
      if (inFlightSyncBySession.get(sessionId) === sync) {
        inFlightSyncBySession.delete(sessionId);
      }
    });
    inFlightSyncBySession.set(sessionId, sync);
    return sync;
  };

  const flush = async (): Promise<void> => {
    await withWriteLock(async () => {
      await drainPendingLocked();
    });
  };

  return {
    record(event: AccountProxyRecordedSessionResponse): void {
      if (event.sessionId.startsWith(UNADDRESSABLE_SESSION_PREFIX)) return;
      if (pendingRecords.length >= MAX_PENDING_RECORDS) {
        const dropped = pendingRecords.shift();
        if (dropped) markGapped(dropped.sessionId);
      }
      pendingRecords.push(event);
      scheduleDrain();
    },
    async list(
      sessionId: string,
      lookupAccount?: AccountProxyAccountLookup,
    ): Promise<AccountProxySessionAccount[]> {
      await flush();
      if (inFlightSyncBySession.has(sessionId) || needsSync(sessionId)) {
        await ensureSessionSynced(sessionId);
        if (pendingRecords.length > 0) await flush();
      }
      const replayCountBefore = replayCountBySession.get(sessionId) ?? 0;
      let result = await options.runOnDaemon((client, signal) =>
        client.query(
          'core.integration.accountProxy.sessionAccounts.list',
          { sessionId },
          { signal },
        ),
      );
      const sameInstance = observeStoreInstance(result.storeInstanceId);
      if (
        !sameInstance ||
        inFlightSyncBySession.has(sessionId) ||
        needsSync(sessionId)
      ) {
        await ensureSessionSynced(sessionId);
        if (pendingRecords.length > 0) await flush();
        result = await options.runOnDaemon((client, signal) =>
          client.query(
            'core.integration.accountProxy.sessionAccounts.list',
            { sessionId },
            { signal },
          ),
        );
        observeStoreInstance(result.storeInstanceId);
      } else if (
        (replayCountBySession.get(sessionId) ?? 0) !== replayCountBefore
      ) {
        result = await options.runOnDaemon((client, signal) =>
          client.query(
            'core.integration.accountProxy.sessionAccounts.list',
            { sessionId },
            { signal },
          ),
        );
        observeStoreInstance(result.storeInstanceId);
      }
      return enrichAccounts(result.accounts, lookupAccount);
    },
    flush,
  };
}

const defaultRoute = createAccountProxySessionAccountsDaemonRoute({
  runOnDaemon: (run) => runOnDefaultDaemon(run),
});

export function recordAccountProxySessionResponseInDaemon(
  event: AccountProxyRecordedSessionResponse,
): void {
  if (!selectDaemonAccountProxySessionAccounts()) return;
  defaultRoute.record(event);
}

registerAccountProxySessionRecordSink(
  recordAccountProxySessionResponseInDaemon,
);

export function listAccountProxySessionAccountsFromDaemon(
  sessionId: string,
  lookupAccount?: AccountProxyAccountLookup,
): Promise<AccountProxySessionAccount[]> {
  return defaultRoute.list(sessionId, lookupAccount);
}
