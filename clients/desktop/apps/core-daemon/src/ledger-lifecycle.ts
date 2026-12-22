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
  notifyLedgerContainerRemovedExternally,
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
import type { DaemonLedgerHost } from './ledger-host';

/*
 * CAN-9905 LG-3b1/LG-3b2 (boss Rulings 16:18, 16:56 and 17:31 UK Dec 14): the
 * Agent Ledger's lifecycle, session-end sweep and sync run on core-daemon,
 * over the store it alone writes. Main's participants arrive as the
 * `core.ledger.lifecycle.*`, `workspace.capture`, `intent.record`,
 * `session.ended` and `sync.control` operations. Sync reaches the mirror
 * through the daemon's own cloud custody (Ruling 12:00 R4).
 *
 * What only main holds, the daemon reads back over the Ledger host channel:
 * - workspace, worktree, Work Entry and archive reads (Q3, TRANSITIONAL until
 *   L6 moves those stores), with main's own strict readers;
 * - a delegate's run generation and whether a chat is archived;
 * - workspace ownership and the mirror's `ledger-global-v1` capability.
 * Main's admission fences (a delegate's sweep, a pipeline execution) are held
 * across the boundary by a two-phase lease (gap fix 2): main enters the fence
 * and holds it until the daemon releases the lease or it expires.
 */

/** Main's answer to one read-back over the host channel. */
export type LedgerHostAsk = (
  port: LedgerHostPort,
  args: unknown,
) => Promise<unknown>;

/** A lease outcome as main's fence reports it. */
export type LedgerLeaseOutcome = 'applied' | 'superseded' | 'unknown';

type LeaseGrant =
  | {
      readonly granted: true;
      readonly leaseId: string;
      readonly expiresAt: string;
    }
  | { readonly granted: false; readonly outcome: LedgerLeaseOutcome };

/**
 * Runs `apply` only while main holds the named admission fence (gap fix 2).
 * The lease ends at `expiresAt`: `apply` is aborted then and the outcome is
 * `unknown`, as is any failure to reach main. Main reports the fence's own
 * outcome on release.
 */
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
  /** A content-free diagnostic: a step and a reason code. */
  readonly log: (kind: string, reason: string) => void;
  /** The daemon's cloud custody; absent without a provisioned account. */
  readonly cloud?: () =>
    | {
        readonly authority: Pick<CloudAccountAuthority, 'read'>;
        readonly requests: CloudAccountRequestPort;
      }
    | undefined;
  /** The mirror refused summaries: main reads enforced settings again. */
  readonly onSyncProhibited?: () => void;
  /**
   * CAN-6995: a worktree's chat tabs from the daemon's own chat host, where
   * the compiled rows hand chats to core-daemon; undefined while Electron
   * main owns them, which answers the read instead.
   */
  readonly ownedChatTabs?: () =>
    | LedgerHostPorts['readChatTabsFile']
    | undefined;
}

export interface DaemonLedgerLifecycle {
  readonly module: RuntimeModule;
  /** Waits for queued lifecycle work, before the store closes. */
  close(): Promise<void>;
}

/**
 * Admits main's sync on/off controls in main's own order (CAN-9905, Ruling
 * 07:35 UK Dec 16). Only `enable` and `stop` set whether sync runs, so only
 * they are ordered: the last admitted `(epoch, seq)` among them is kept, and
 * a lower `seq` in the same epoch is refused before anything is applied, so a
 * late On cannot undo a newer Off. Another epoch (main restarted) is never
 * refused and becomes current; the same `seq` again is a retry and is
 * admitted. `facts`, `request` and `rebindGuest`, and any control without
 * `order`, are admitted whatever their place and leave the record alone, so a
 * newer one of them never refuses an older On or Off. The check and the
 * record run before the handler's first await: arrival order is admission
 * order. Admission is not completion; a `stop` still running may finish
 * after a newer control is applied.
 */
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

/** Main checks archive manifests; the daemon never reads one itself. */
function mainOnlyManifestCheck(
  value: unknown,
): value is ArchivedContainerManifest {
  void value;
  return mainOnly();
}

/** The daemon's ports for the Ledger engine (`installLedgerHostPorts`). */
function daemonLedgerHostPorts(
  host: DaemonLedgerHost,
  { ask, log, ownedChatTabs }: DaemonLedgerLifecycleOptions,
): LedgerHostPorts {
  return {
    callLedgerStore: (method, args) => host.callStore(method, args),
    ledgerJournal: (journal) => host.journal(journal),
    statLedgerDatabase: async () => {
      const mayExist = await host.databaseMayExist();
      return { isFile: (): boolean => mayExist };
    },
    // The lifecycle reads container persistence back from main, below.
    getArchivedContainerDir: mainOnly,
    getArchivedContainerManifestPath: mainOnly,
    getWorkspaceWorkEntriesFilePath: mainOnly,
    isArchivedContainerManifest: mainOnlyManifestCheck,
    parseWorkEntriesFile: mainOnly,
    readWorkspaceIndex: mainOnly,
    readWorkspaceWorktreesUnlocked: mainOnly,
    // CAN-6995: under the agent host flip main builds no chat state, so
    // the daemon reads its own chats; otherwise main answers.
    readChatTabsFile: (projectId, worktreeId) => {
      const owned = ownedChatTabs?.();
      if (owned) return owned(projectId, worktreeId);
      return ask('chatTabs', { projectId, worktreeId }) as ReturnType<
        LedgerHostPorts['readChatTabsFile']
      >;
    },
    getWorkspaceWorktreeCreatedAt: (workspaceId, worktreeId) =>
      ask('worktreeCreatedAt', { workspaceId, worktreeId }) as Promise<
        string | null
      >,
    readWorkEntriesFile: (workspaceId) =>
      ask('workEntries', { workspaceId }) as ReturnType<
        LedgerHostPorts['readWorkEntriesFile']
      >,
    recordAppDiagnostic: (record) => log(record.kind, record.reason),
    // LG-3b2: sync runs here, so the purge drains in process (LD10).
    requestLedgerSync: () => requestLedgerSync(),
    drainLedgerScopeBeforePurge: (ledgerId) =>
      drainLedgerScopeBeforePurge(ledgerId),
    lifecyclePersistence: ledgerLifecyclePersistenceReadBack((read) =>
      ask('lifecyclePersistence', read),
    ),
  };
}

/**
 * Composes the Ledger lifecycle and session-end sweep on the daemon and
 * the module serving main's participants. Installs the engine's host ports.
 */
export function createDaemonLedgerLifecycle(
  host: DaemonLedgerHost,
  options: DaemonLedgerLifecycleOptions,
): DaemonLedgerLifecycle {
  const { ask } = options;
  // This daemon owns the Ledger of its process; in a test process that
  // already holds ports (main's, or an earlier daemon's) it takes over, and
  // the engine is rebuilt over its ports.
  const uninstall = installLedgerHostPorts(
    daemonLedgerHostPorts(host, options),
    { replace: true },
  );
  resetDesktopLedgerLifecycle();
  registerLedgerDelegateGenerationSource(
    (target, delegationId) =>
      ask('delegateGeneration', { target, delegationId }) as Promise<
        number | null | 'gone'
      >,
  );
  registerLedgerChatArchivedSource(
    (target, chatId) =>
      ask('chatArchived', { target, chatId }) as Promise<boolean | null>,
  );
  registerLedgerDelegateSweepAdmission(
    (target, delegationId, runGeneration, apply) =>
      withLedgerHostLease(
        ask,
        { kind: 'delegateSweep', key: { target, delegationId, runGeneration } },
        apply,
      ),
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
              notifyLedgerContainerRemovedExternally(
                notice.container,
                notice.containerCreatedAt,
              );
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

/**
 * Configures the daemon's Ledger sync (LG-3b2): the account from the
 * daemon's custody, the facts only main holds (sent with `sync.control`),
 * main's workspace ownership and capability reads. Returns the facts setter,
 * which tells sync that its policy inputs may have changed.
 */
function configureDaemonLedgerSync({
  ask,
  cloud,
  log,
  onSyncProhibited,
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
      (
        ask('workspaceOwner', { container }) as Promise<LedgerWorkspaceOwner>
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
    fastTiming: () => facts?.fastTiming === true,
  });
  setLedgerSyncProhibitionHandler(onSyncProhibited ?? ((): void => undefined));
  return {
    set(next): void {
      facts = next;
      listeners.forEach((listener) => listener());
    },
  };
}
