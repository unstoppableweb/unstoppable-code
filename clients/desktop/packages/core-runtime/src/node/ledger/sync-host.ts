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
import { LedgerSyncService, type LedgerSyncDiagnostic } from './sync-service';

export interface LedgerSyncHostDeps {
  readonly mirror: LedgerMirrorClient;
  readonly readAccount: () => Promise<LedgerSyncAccount | null>;
  readonly readDevice: () => Promise<{
    readonly deviceId: string;
    readonly installationGeneration: number;
  } | null>;
  readonly readWorkspaceOwner: (
    container: LedgerContainer,
  ) => Promise<LedgerWorkspaceOwner>;
  readonly supportsGlobalScopes: (options: {
    readonly live: boolean;
  }) => Promise<boolean>;
  readonly recordDiagnostic: (record: LedgerSyncHostDiagnostic) => void;
  readonly onPolicyInputsChanged: (listener: () => void) => () => void;
}

export interface LedgerSyncHostDiagnostic {
  readonly version: 1;
  readonly timestamp: string;
  readonly kind: 'ledger_sync_failed';
  readonly reason: string;
}

let deps: LedgerSyncHostDeps | undefined;

export function configureLedgerSyncHost(next: LedgerSyncHostDeps): void {
  deps = next;
  service = undefined;
  guestRebinder = undefined;
}

function host(): LedgerSyncHostDeps {
  if (deps === undefined) throw new Error('Ledger sync is not configured');
  return deps;
}

const DIAGNOSTIC_REPEAT_MS = 10 * 60_000;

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

export async function ledgerDatabaseExists(): Promise<boolean> {
  if (databaseFound) return true;
  try {
    databaseFound = (await statLedgerDatabase()).isFile();
  } catch {
    return false;
  }
  return databaseFound;
}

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

export function setLedgerSyncProhibitionHandler(handler: () => void): void {
  reprobeEnforcedSettings = handler;
}

let enabled = false;
let service: LedgerSyncService | undefined;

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
  });
  return service;
}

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

export function requestLedgerSync(): void {
  if (enabled) getLedgerSyncService().requestSync('local_change');
}

export async function stopLedgerSync(): Promise<void> {
  enabled = false;
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  await service?.stop().catch((): undefined => undefined);
}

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

export function rebindLedgerGuestScopes(
  fromAccountId: string,
  toAccountId: string,
): Promise<void> {
  return getLedgerGuestRebinder().record(fromAccountId, toAccountId);
}
