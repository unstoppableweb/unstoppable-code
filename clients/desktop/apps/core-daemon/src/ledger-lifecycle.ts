import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CloudAccountAuthority } from '@canopy/core-runtime/node/cloud-account/authority';
import type { CloudAccountRequestPort } from '@canopy/core-runtime/node/cloud-account/request-port';
import {
  installLedgerHostPorts,
  LedgerHostPortsUnavailableError,
  type ArchivedContainerManifest,
  type LedgerHostPorts,
} from '@canopy/core-runtime/node/ledger/host-ports';
import {
  captureLedgerWorkspaceIncarnations,
  discardLedgerMoveIntent,
  notifyLedgerContainerArchived,
  notifyLedgerContainerMoved,
  notifyLedgerContainerPurged,
  notifyLedgerContainerRestored,
  notifyLedgerWorkspaceDeleted,
  recordLedgerMoveIntent,
  recordLedgerRestoreIntent,
  reconcileLedgerScopesAtStartup,
  resetDesktopLedgerLifecycle,
  whenLedgerLifecycleIdle,
} from '@canopy/core-runtime/node/ledger/lifecycle';
import { ledgerLifecyclePersistenceReadBack } from '@canopy/core-runtime/node/ledger/lifecycle-persistence';
import { createLedgerMirrorClient } from '@canopy/core-runtime/node/ledger/mirror-client';
import {
  notifyLedgerSessionEnded,
  registerLedgerChatArchivedSource,
  registerLedgerDelegateGenerationSource,
  registerLedgerDelegateSweepAdmission,
} from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import {
  configureLedgerSyncHost,
  drainLedgerScopeBeforePurge,
  rebindLedgerGuestScopes,
  requestLedgerSync,
  setLedgerSyncEnabled,
  setLedgerSyncProhibitionHandler,
  stopLedgerSync,
} from '@canopy/core-runtime/node/ledger/sync-host';
import type { LedgerWorkspaceOwner } from '@canopy/core-runtime/node/ledger/sync-policy';
import {
  LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
  LEDGER_LIFECYCLE_SCHEMA_REVISIONS,
  type LedgerHostPort,
  type LedgerSyncControl,
  type LedgerSyncControlOrder,
  type LedgerSyncFacts,
} from '@canopy/protocol/canopy-core';
import type { DaemonLedgerDelegates } from './ledger-delegates';
import type { DaemonLedgerHost } from './ledger-host';
import type { DaemonLedgerLocalReads } from './ledger-local-reads';

export type LedgerHostAsk = (
  port: LedgerHostPort,
  args: unknown,
) => Promise<unknown>;

export type LedgerLeaseOutcome = 'applied' | 'superseded' | 'unknown';

type LeaseGrant =
  | {
      readonly granted: true;
      readonly leaseId: string;
      readonly expiresAt: string;
    }
  | { readonly granted: false; readonly outcome: LedgerLeaseOutcome };

export async function withLedgerHostLease(
  ask: LedgerHostAsk,
  admission: {
    readonly kind: 'delegateSweep' | 'pipeline';
    readonly key: unknown;
  },
  apply: (signal: AbortSignal) => Promise<void>,
): Promise<LedgerLeaseOutcome> {
  let grant: LeaseGrant;
  try {
    grant = (await ask('admissionAcquire', admission)) as LeaseGrant;
  } catch {
    return 'unknown';
  }
  if (!grant.granted) return grant.outcome;
  const lease = new AbortController();
  const timer = setTimeout(
    () => lease.abort(),
    Math.max(0, Date.parse(grant.expiresAt) - Date.now()),
  );
  let applied = true;
  try {
    await apply(lease.signal);
  } catch {
    applied = false;
  } finally {
    clearTimeout(timer);
  }
  const outcome = applied && !lease.signal.aborted ? 'applied' : 'unknown';
  try {
    return (await ask('admissionRelease', {
      leaseId: grant.leaseId,
      outcome,
    })) as LedgerLeaseOutcome;
  } catch {
    return 'unknown';
  }
}

export interface DaemonLedgerLifecycleOptions {
  readonly ask: LedgerHostAsk;
  readonly delegates?: () => DaemonLedgerDelegates | undefined;
  readonly log: (kind: string, reason: string) => void;
  readonly cloud?: () =>
    | {
        readonly authority: Pick<CloudAccountAuthority, 'read'>;
        readonly requests: CloudAccountRequestPort;
      }
    | undefined;
  readonly onSyncProhibited?: () => void;
  readonly ownedChatTabs?: () =>
    | LedgerHostPorts['readChatTabsFile']
    | undefined;
  readonly localReads?: DaemonLedgerLocalReads;
}

export interface DaemonLedgerLifecycle {
  readonly module: RuntimeModule;
  close(): Promise<void>;
}

export function createLedgerSyncControlOrder(
  log: DaemonLedgerLifecycleOptions['log'],
): {
  admit(
    action: LedgerSyncControl['action'],
    order: LedgerSyncControlOrder | undefined,
  ): void;
} {
  let last: LedgerSyncControlOrder | undefined;
  return {
    admit(action, order): void {
      if (order === undefined || (action !== 'enable' && action !== 'stop'))
        return;
      if (last?.epoch === order.epoch && order.seq < last.seq) {
        log('ledgerSyncControl', 'stale_refused');
        throw new CanopyOperationError({
          kind: 'conflict',
          message: 'A newer sync on/off control was already admitted.',
          retry: { kind: 'never' },
        });
      }
      last = order;
    },
  };
}

function mainOnly(): never {
  throw new LedgerHostPortsUnavailableError();
}

function mainOnlyManifestCheck(
  value: unknown,
): value is ArchivedContainerManifest {
  void value;
  return mainOnly();
}

async function readOwnedChatArchived(
  readTabs: LedgerHostPorts['readChatTabsFile'],
  target: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): Promise<boolean> {
  const { projectId, worktreeId } = target;
  await readTabs(projectId, worktreeId);
  const { resolveDaemonChatLegacyPaths } = await import('./chat-host-ports');
  const { readCommittedChatIndexes } =
    await import('@canopy/core-runtime/node/chat/storage/chat-storage-read');
  const committed = await readCommittedChatIndexes(
    resolveDaemonChatLegacyPaths(projectId, worktreeId),
  );
  return (
    committed?.archive.archived.some(({ tab }) => tab.id === chatId) ?? false
  );
}

function daemonLedgerHostPorts(
  host: DaemonLedgerHost,
  { ask, log, ownedChatTabs, localReads }: DaemonLedgerLifecycleOptions,
): LedgerHostPorts {
  return {
    callLedgerStore: (method, args) => host.callStore(method, args),
    ledgerJournal: (journal) => host.journal(journal),
    statLedgerDatabase: async () => {
      const mayExist = await host.databaseMayExist();
      return { isFile: (): boolean => mayExist };
    },
    getArchivedContainerDir: mainOnly,
    getArchivedContainerManifestPath: mainOnly,
    getWorkspaceWorkEntriesFilePath: mainOnly,
    isArchivedContainerManifest: mainOnlyManifestCheck,
    parseWorkEntriesFile: mainOnly,
    readWorkspaceIndex: mainOnly,
    readWorkspaceWorktreesUnlocked: mainOnly,
    readChatTabsFile: (projectId, worktreeId) => {
      const owned = ownedChatTabs?.();
      if (owned) return owned(projectId, worktreeId);
      return ask('chatTabs', { projectId, worktreeId }) as ReturnType<
        LedgerHostPorts['readChatTabsFile']
      >;
    },
    getWorkspaceWorktreeCreatedAt: (workspaceId, worktreeId) =>
      localReads
        ? localReads.worktreeCreatedAt(workspaceId, worktreeId)
        : (ask('worktreeCreatedAt', { workspaceId, worktreeId }) as Promise<
            string | null
          >),
    readWorkEntriesFile: (workspaceId) =>
      localReads
        ? localReads.workEntries(workspaceId)
        : (ask('workEntries', { workspaceId }) as ReturnType<
            LedgerHostPorts['readWorkEntriesFile']
          >),
    recordAppDiagnostic: (record) => log(record.kind, record.reason),
    requestLedgerSync: () => requestLedgerSync(),
    drainLedgerScopeBeforePurge: (ledgerId) =>
      drainLedgerScopeBeforePurge(ledgerId),
    lifecyclePersistence:
      localReads?.lifecyclePersistence ??
      ledgerLifecyclePersistenceReadBack((read) =>
        ask('lifecyclePersistence', read),
      ),
  };
}

export function createDaemonLedgerLifecycle(
  host: DaemonLedgerHost,
  options: DaemonLedgerLifecycleOptions,
): DaemonLedgerLifecycle {
  const { ask, delegates, log, ownedChatTabs } = options;
  const uninstall = installLedgerHostPorts(
    daemonLedgerHostPorts(host, options),
    { replace: true },
  );
  resetDesktopLedgerLifecycle();
  registerLedgerDelegateGenerationSource((target, delegationId) => {
    const owned = delegates?.();
    return owned
      ? owned.generation(target, delegationId)
      : (ask('delegateGeneration', { target, delegationId }) as Promise<
          number | null | 'gone'
        >);
  });
  registerLedgerChatArchivedSource(async (target, chatId) => {
    const readTabs = ownedChatTabs?.();
    let archived: boolean | null = null;
    try {
      archived = readTabs
        ? await readOwnedChatArchived(readTabs, target, chatId)
        : ((await ask('chatArchived', { target, chatId })) as boolean | null);
    } catch {}
    if (archived === null)
      log(
        'ledger_lifecycle_failed',
        'session_end_sweep: CHAT_ARCHIVED_UNREADABLE',
      );
    return archived;
  });
  registerLedgerDelegateSweepAdmission(
    (target, delegationId, runGeneration, apply) => {
      const owned = delegates?.();
      if (owned)
        return owned.admission(target, delegationId, runGeneration, apply);
      return withLedgerHostLease(
        ask,
        { kind: 'delegateSweep', key: { target, delegationId, runGeneration } },
        apply,
      );
    },
  );
  const facts = configureDaemonLedgerSync(options);
  const syncOrder = createLedgerSyncControlOrder(options.log);

  const accepted = { accepted: true as const };
  const module = defineRuntimeModule({
    name: 'core.ledger.lifecycle',
    plane: 'core',
    schemaRevisions: LEDGER_LIFECYCLE_SCHEMA_REVISIONS,
    definitions: {
      queries: LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
      instructions: LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.ledger.workspace.capture': async ({
          workspaceId,
          archivedManifests,
        }) => {
          const capture = await captureLedgerWorkspaceIncarnations(
            workspaceId,
            archivedManifests,
          );
          return {
            capture:
              capture === null
                ? null
                : { incarnations: [...capture.incarnations] },
          };
        },
      },
      instructions: {
        'core.ledger.lifecycle.notify': ({ notice }) => {
          switch (notice.kind) {
            case 'archived':
              notifyLedgerContainerArchived(notice.incarnation, {
                retained: notice.retained,
              });
              break;
            case 'restored':
              notifyLedgerContainerRestored(notice.archived, notice.restored);
              break;
            case 'moved':
              notifyLedgerContainerMoved(notice.from, notice.to);
              break;
            case 'moveDiscarded':
              discardLedgerMoveIntent(notice.from, notice.to);
              break;
            case 'purged':
              notifyLedgerContainerPurged(notice.incarnation);
              break;
            case 'removedExternally':
              break;
            case 'workspaceDeleted':
              notifyLedgerWorkspaceDeleted(notice.capture);
              break;
          }
          return Promise.resolve(accepted);
        },
        'core.ledger.intent.record': async ({ kind, from, to, waitMs }) => {
          const wait = waitMs === undefined ? {} : { waitMs };
          return {
            recording: await (kind === 'rebind'
              ? recordLedgerRestoreIntent(from, to, wait)
              : recordLedgerMoveIntent(from, to, wait)),
          };
        },
        'core.ledger.lifecycle.reconcile': async () => ({
          outcome: await reconcileLedgerScopesAtStartup(),
        }),
        'core.ledger.session.ended': async ({ transition }) => ({
          outcome: await notifyLedgerSessionEnded(transition),
        }),
        'core.ledger.sync.control': async ({ control, order }) => {
          syncOrder.admit(control.action, order);
          switch (control.action) {
            case 'enable':
              if (control.facts !== undefined) facts.set(control.facts);
              setLedgerSyncEnabled(control.enabled);
              break;
            case 'facts':
              facts.set(control.facts);
              break;
            case 'request':
              requestLedgerSync();
              break;
            case 'stop':
              await stopLedgerSync();
              break;
            case 'rebindGuest':
              await rebindLedgerGuestScopes(
                control.fromAccountId,
                control.toAccountId,
              );
              break;
          }
          return accepted;
        },
      },
      streams: {},
    },
  });

  return {
    module,
    close: async (): Promise<void> => {
      await stopLedgerSync();
      await whenLedgerLifecycleIdle();
      registerLedgerDelegateSweepAdmission(undefined);
      registerLedgerChatArchivedSource(undefined);
      registerLedgerDelegateGenerationSource(undefined);
      uninstall();
      resetDesktopLedgerLifecycle();
    },
  };
}

function configureDaemonLedgerSync({
  ask,
  cloud,
  log,
  onSyncProhibited,
  localReads,
}: DaemonLedgerLifecycleOptions): { set(next: LedgerSyncFacts): void } {
  let facts: LedgerSyncFacts | undefined;
  const listeners = new Set<() => void>();
  const inactive = Promise.resolve({
    kind: 'refused',
    reason: 'inactive',
  } as const);
  const requests: CloudAccountRequestPort = {
    current: () => cloud?.()?.requests.current() ?? inactive,
    request: (input) => cloud?.()?.requests.request(input) ?? inactive,
    onAccountChanged: (listener) =>
      cloud?.()?.requests.onAccountChanged(listener) ?? ((): void => undefined),
  };
  configureLedgerSyncHost({
    mirror: createLedgerMirrorClient(requests),
    readAccount: async () => {
      const read = await cloud?.()?.authority.read();
      const record = read?.kind === 'ok' ? read.record : null;
      if (!record?.accountId || facts === undefined) return null;
      const lapsed = new Set(facts.lapsedOrganizationIds);
      const organizationIds = new Set(record.organizationIds);
      return {
        id: record.accountId,
        organizationIds,
        lapsedOrganizationIds: new Set(
          [...organizationIds].filter((id) => lapsed.has(id)),
        ),
        summaries: facts.summaries,
        summariesProhibited: facts.summariesProhibited,
      };
    },
    readDevice: () =>
      Promise.resolve(
        facts?.deviceId && facts.installationGeneration !== null
          ? {
              deviceId: facts.deviceId,
              installationGeneration: facts.installationGeneration,
            }
          : null,
      ),
    readWorkspaceOwner: (container) =>
      (localReads
        ? localReads.workspaceOwner(container)
        : (ask('workspaceOwner', {
            container,
          }) as Promise<LedgerWorkspaceOwner>)
      ).catch((): LedgerWorkspaceOwner => ({ kind: 'unknown' })),
    supportsGlobalScopes: ({ live }) =>
      ask('globalScopes', { live }).then(
        (value) => value === true,
        () => false,
      ),
    recordDiagnostic: (record) => log(record.kind, record.reason),
    onPolicyInputsChanged: (listener) => {
      listeners.add(listener);
      const off = requests.onAccountChanged(listener);
      return (): void => {
        listeners.delete(listener);
        off();
      };
    },
  });
  setLedgerSyncProhibitionHandler(onSyncProhibited ?? ((): void => undefined));
  return {
    set(next): void {
      facts = next;
      listeners.forEach((listener) => listener());
    },
  };
}
