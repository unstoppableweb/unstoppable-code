import { randomUUID } from 'node:crypto';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import {
  LedgerWriterSessionSchema,
  type LedgerWriterSession,
} from '@canopy/protocol/ledger-sync';
import { notifyLedgerSyncChanged, onLedgerEntryChanged } from './change-events';
import {
  createLedgerGuestRebindJournal,
  createLedgerGuestRebinder,
  type LedgerGuestRebinder,
} from './guest-rebind-intents';
import { ledgerJournal, statLedgerDatabase } from './host-ports';
import type { LedgerMirrorClient } from './mirror-contracts';
import type { LedgerSyncStatusSource } from './service';
import { getLedgerStoreClient } from './storage-client';
import { LedgerStorageHostError } from './storage-host';
import {
  ledgerSyncPolicyKey,
  type LedgerSyncAccount,
  type LedgerWorkspaceOwner,
} from './sync-policy';
import {
  LedgerSyncService,
  type LedgerSyncDiagnostic,
  type LedgerSyncTiming,
} from './sync-service';

/*
 * The Ledger sync host (phase 13), on core-daemon since CAN-9905 LG-3b: the
 * sync service over the store and the mirror, fed by the signed-in account
 * (the daemon's cloud custody), effective `summaries` sharing, workspace
 * ownership and this launch's writer session (E06). It runs while
 * `canopy-ledger-enabled` is on, and only ever reads the Ledger database once
 * it exists. What it reads from its host is configured once, below.
 */

/** What the sync host reads from the process that runs it. */
export interface LedgerSyncHostDeps {
  readonly mirror: LedgerMirrorClient;
  /** The signed-in account as sync reads it; null when there is none. */
  readonly readAccount: () => Promise<LedgerSyncAccount | null>;
  /** This device's portal id and installation generation; null when unknown. */
  readonly readDevice: () => Promise<{
    readonly deviceId: string;
    readonly installationGeneration: number;
  } | null>;
  readonly readWorkspaceOwner: (
    container: LedgerContainer,
  ) => Promise<LedgerWorkspaceOwner>;
  /** Whether the mirror advertises `ledger-global-v1`; fails closed. */
  readonly supportsGlobalScopes: (options: {
    readonly live: boolean;
  }) => Promise<boolean>;
  readonly recordDiagnostic: (record: LedgerSyncHostDiagnostic) => void;
  /** Calls `listener` when the account or what it may share may have changed. */
  readonly onPolicyInputsChanged: (listener: () => void) => () => void;
  /** Quick timing for the E2E build's Ledger specs, which ask for it. */
  readonly fastTiming: () => boolean;
}

export interface LedgerSyncHostDiagnostic {
  readonly version: 1;
  readonly timestamp: string;
  readonly kind: 'ledger_sync_failed';
  readonly reason: string;
}

let deps: LedgerSyncHostDeps | undefined;

/**
 * Configures the host's sync inputs before sync is enabled. A later host in
 * the same process (a test's newer daemon) gets a sync engine of its own.
 */
export function configureLedgerSyncHost(next: LedgerSyncHostDeps): void {
  deps = next;
  service = undefined;
  guestRebinder = undefined;
}

function host(): LedgerSyncHostDeps {
  if (deps === undefined) throw new Error('Ledger sync is not configured');
  return deps;
}

/** The same diagnostic reason at most this often, so a stuck state is one line. */
const DIAGNOSTIC_REPEAT_MS = 10 * 60_000;

function ledgerSyncTiming(): Partial<LedgerSyncTiming> {
  return host().fastTiming()
    ? {
        startupDelayMs: 500,
        localChangeDelayMs: 200,
        policyChangeDelayMs: 100,
        retryInitialMs: 200,
        retryMaxMs: 1_000,
      }
    : {};
}

let launchNonce: string | undefined;
let launchSession: Promise<LedgerWriterSession | null> | undefined;

async function buildWriterSession(): Promise<LedgerWriterSession | null> {
  try {
    const device = await host().readDevice();
    if (device === null) return null;
    launchNonce ??= randomUUID();
    const parsed = LedgerWriterSessionSchema.safeParse({
      deviceId: device.deviceId,
      installationGeneration: device.installationGeneration,
      nonce: launchNonce,
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * This launch's writer session (E06): the portal device, the installation's
 * generation and a nonce minted for the launch. Read once; a failed read is
 * tried again next time.
 */
function readLedgerWriterSession(): Promise<LedgerWriterSession | null> {
  launchSession ??= buildWriterSession().then(
    (session): LedgerWriterSession | null => {
      if (session === null) launchSession = undefined;
      return session;
    },
  );
  return launchSession;
}

let databaseFound = false;

/** Whether the Ledger database exists. Sync and the Feed never create it. */
export async function ledgerDatabaseExists(): Promise<boolean> {
  if (databaseFound) return true;
  try {
    databaseFound = (await statLedgerDatabase()).isFile();
  } catch {
    return false;
  }
  return databaseFound;
}

/**
 * Records sync diagnostics as global `ledger_sync_failed` app diagnostics: a
 * code and a reason code or count, never ledger, entry or container IDs, or
 * entry text. The same reason is recorded at most every 10 minutes.
 */
export function createLedgerSyncDiagnosticRecorder(
  record: (event: LedgerSyncHostDiagnostic) => void,
  now: () => number = Date.now,
): (diagnostic: LedgerSyncDiagnostic) => void {
  const recordedAt = new Map<string, number>();
  return (diagnostic): void => {
    const reason = `${diagnostic.code}: ${diagnostic.detail}`;
    const at = now();
    const last = recordedAt.get(reason);
    if (last !== undefined && at - last < DIAGNOSTIC_REPEAT_MS) return;
    recordedAt.set(reason, at);
    record({
      version: 1,
      timestamp: new Date(at).toISOString(),
      kind: 'ledger_sync_failed',
      reason,
    });
  };
}

const recordLedgerSyncDiagnostic = createLedgerSyncDiagnosticRecorder(
  (event): void => {
    host().recordDiagnostic(event);
  },
);

let reprobeEnforcedSettings: () => void = (): void => undefined;

/**
 * What the host does when the mirror refuses summaries before this device's
 * policy said so: read the organizations' enforced settings again.
 */
export function setLedgerSyncProhibitionHandler(handler: () => void): void {
  reprobeEnforcedSettings = handler;
}

let enabled = false;
let service: LedgerSyncService | undefined;

/** The Ledger sync service. Creating it reads and sends nothing. */
export function getLedgerSyncService(): LedgerSyncService {
  service ??= new LedgerSyncService({
    store: getLedgerStoreClient,
    mirror: host().mirror,
    isEnabled: (): boolean => enabled,
    databaseExists: ledgerDatabaseExists,
    readAccount: (): Promise<LedgerSyncAccount | null> => host().readAccount(),
    readSession: readLedgerWriterSession,
    readWorkspaceOwner: (container): Promise<LedgerWorkspaceOwner> =>
      host().readWorkspaceOwner(container),
    supportsGlobalScopes: (options): Promise<boolean> =>
      host().supportsGlobalScopes(options),
    onScopeSyncChanged: (container, ledgerId): void => {
      notifyLedgerSyncChanged({ kind: 'scope', container, ledgerId });
    },
    onProhibited: (): void => {
      reprobeEnforcedSettings();
    },
    recordDiagnostic: recordLedgerSyncDiagnostic,
    timing: ledgerSyncTiming(),
  });
  return service;
}

/** What a scope's revisions show beyond the store's facts, for the core service. */
export const desktopLedgerSyncStatus: LedgerSyncStatusSource = {
  hold: (scope) => getLedgerSyncService().holdFor(scope.accountId),
  audienceChangePending: (scope) =>
    getLedgerSyncService().isAudienceChangePending({
      ledgerId: scope.ledgerId,
      accountId: scope.accountId,
      container: scope.container,
    }),
};

let policyKey: string | undefined;

/**
 * After the account, its organizations or summary sharing may have changed:
 * when what may sync, or where, did change, every scope is looked at again
 * and every view re-reads its sync states.
 */
async function checkLedgerSyncPolicy(): Promise<void> {
  const key = ledgerSyncPolicyKey(
    await host()
      .readAccount()
      .catch((): null => null),
  );
  if (key === policyKey) return;
  policyKey = key;
  getLedgerSyncService().requestSync('policy');
  notifyLedgerSyncChanged({ kind: 'all' });
}

let unsubscribers: Array<() => void> = [];

function subscribeTriggers(): void {
  if (unsubscribers.length > 0) return;
  unsubscribers = [
    onLedgerEntryChanged((): void => {
      getLedgerSyncService().requestSync('local_change');
    }),
    host().onPolicyInputsChanged((): void => {
      void checkLedgerSyncPolicy();
    }),
  ];
}

/**
 * Follows `canopy-ledger-enabled`: sync starts with a scheduled check when it
 * turns on, and stops, cancelling what is in flight, when it turns off.
 */
export function setLedgerSyncEnabled(next: boolean): void {
  if (next === enabled) return;
  enabled = next;
  if (next) {
    subscribeTriggers();
    getLedgerSyncService().start();
    notifyLedgerSyncChanged({ kind: 'all' });
    void getLedgerGuestRebinder().replay();
    return;
  }
  void service?.stop();
}

/**
 * Something other than an entry command added to a scope's outbox, such as an
 * archive or a restore: sync sends it soon, while sync is on.
 */
export function requestLedgerSync(): void {
  if (enabled) getLedgerSyncService().requestSync('local_change');
}

/** Stops sync before the Ledger's storage shuts down. Never rejects. */
export async function stopLedgerSync(): Promise<void> {
  enabled = false;
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  await service?.stop().catch((): undefined => undefined);
}

/**
 * Sends a retiring scope's outbox before its purge, waiting a bounded time
 * (LD10). Never rejects.
 */
export async function drainLedgerScopeBeforePurge(
  ledgerId: string,
): Promise<void> {
  await getLedgerSyncService().drainScope(ledgerId);
}

let guestRebinder: LedgerGuestRebinder | undefined;

function getLedgerGuestRebinder(): LedgerGuestRebinder {
  guestRebinder ??= createLedgerGuestRebinder({
    journal: createLedgerGuestRebindJournal(
      ledgerJournal('guestRebindIntents'),
      {
        onJournalFailure: (detail): void => {
          recordLedgerSyncDiagnostic({ code: 'rebind_failed', detail });
        },
      },
    ),
    databaseExists: ledgerDatabaseExists,
    rebind: async ({ fromAccountId, toAccountId }): Promise<void> => {
      await getLedgerSyncService().rebindMergedGuest(
        fromAccountId,
        toAccountId,
      );
      notifyLedgerSyncChanged({ kind: 'accounts_rebound' });
    },
    onRebindError: (error): void => {
      recordLedgerSyncDiagnostic({
        code: 'rebind_failed',
        detail:
          error instanceof LedgerStorageHostError ? error.reason : 'UNEXPECTED',
      });
    },
    onJournalFailure: (detail): void => {
      recordLedgerSyncDiagnostic({ code: 'rebind_failed', detail });
    },
  });
  return guestRebinder;
}

/**
 * The server merged a guest account into the account signed in now: the
 * guest's scopes move to it and resume syncing (LD02). Call only after the
 * server confirmed the merge. Resolves once the rebind is recorded durably,
 * before it is applied, so a quit or an unavailable store leaves it for the
 * next time sync starts. Never rejects.
 */
export function rebindLedgerGuestScopes(
  fromAccountId: string,
  toAccountId: string,
): Promise<void> {
  return getLedgerGuestRebinder().record(fromAccountId, toAccountId);
}
