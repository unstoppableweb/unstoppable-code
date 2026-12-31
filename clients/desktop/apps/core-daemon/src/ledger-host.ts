import { randomUUID } from 'node:crypto';
import { LEDGER_E2E_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/ledger/e2e-operations';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { LedgerCallerBinding } from '@canopy/core-runtime/node/ledger/caller-bindings';
import {
  createCoreLedgerInstructionHandlers,
  createCoreLedgerQueryHandlers,
} from '@canopy/core-runtime/node/ledger/core-ledger-handlers';
import {
  registerLedgerDelegateLineageSource,
  registerLedgerNewDelegateSource,
  type LedgerLiveDelegate,
} from '@canopy/core-runtime/node/ledger/delegate-owners';
import {
  createLedgerHostChannel,
  LedgerPipelineAgentMirror,
} from '@canopy/core-runtime/node/ledger/host-channel';
import type { LedgerLiveChat } from '@canopy/core-runtime/node/ledger/actor-directory';
import {
  createLedgerService,
  setLedgerPendingTitleScheduler,
  type LedgerCoreService,
} from '@canopy/core-runtime/node/ledger/service';
import {
  notifyLedgerEntryChanged,
  onLedgerEntryChanged,
  onLedgerSyncChanged,
} from '@canopy/core-runtime/node/ledger/change-events';
import type { CloudAccountRequestPort } from '@canopy/core-runtime/node/cloud-account/request-port';
import { registerLedgerLifecycleCaches } from '@canopy/core-runtime/node/ledger/lifecycle';
import { resolveArchivedLedgerContainerCreatedAt } from '@canopy/core-runtime/node/ledger/scope-bindings';
import { LEDGER_COMMAND_OPERATIONS } from '@canopy/core-runtime/node/ledger/store/requests';
import { desktopLedgerSyncStatus } from '@canopy/core-runtime/node/ledger/sync-host';
import type { LedgerPipelineAgentSource } from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
import type { LedgerLifecycleIntentFile } from '@canopy/core-runtime/node/ledger/lifecycle-intents';
import type { LedgerStorageClient } from '@canopy/core-runtime/node/ledger/ledger-store-client';
import { createWorkerLedgerStoreClient } from '@canopy/core-runtime/node/ledger/storage-client';
import { LedgerStorageHostError } from '@canopy/core-runtime/node/ledger/storage-host';
import { openLedgerStoreCustody } from '@canopy/core-runtime/node/ledger/store-custody';
import {
  CANOPY_INTERFACE_KINDS,
  LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
  LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
  LEDGER_FEED_QUERY_DEFINITIONS,
  LEDGER_GRANTS,
  LEDGER_HOST_GRANT,
  LEDGER_HOST_INSTRUCTION_DEFINITIONS,
  LEDGER_HOST_STREAM_DEFINITIONS,
  LEDGER_INSTRUCTION_DEFINITIONS,
  LEDGER_QUERY_DEFINITIONS,
  LEDGER_STORE_GRANT,
  type LedgerHostChange,
  type LedgerHostPort,
  type LedgerSourceAvailability,
  LEDGER_STORE_QUERY_DEFINITIONS,
  type LedgerJournal,
  type LedgerEntry,
  type LedgerLeftOpenReason,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { createDaemonLedgerFeed } from './ledger-feed';
import { withLedgerHostLease, type LedgerHostAsk } from './ledger-lifecycle';

/*
 * CAN-9905 LG-2a (boss Ruling 12:23 UK Dec 14): the Agent Ledger store on
 * core-daemon, its only writer, on macOS, Linux and Windows. The daemon holds
 * `<dataRoot>/ledger/ledger.sqlite` (EXCLUSIVE lock, opened on first use) and
 * the intent journals beside it. Since LG-3b2 the whole Ledger engine runs
 * here over its own typed client; the transitional store call and journal
 * operations are gone. Main keeps `core.ledger.store.exists`, the database
 * probe, on `core.ledger.store`, which only the launching desktop's proven
 * peer holds.
 */

/** E2E builds only; production bundles fold it to false and drop what it guards. */
declare const __CANOPY_E2E__: boolean | undefined;

/** The grants Electron main's ledger store connection holds. */
export const CORE_LEDGER_STORE_CALLER_GRANTS = [LEDGER_STORE_GRANT] as const;

/**
 * CAN-9905 LG-3a: the grants of Electron main's Ledger connection, which
 * forwards the `core.ledger.*` calls and answers the host channel.
 */
export const CORE_LEDGER_CALLER_GRANTS = [
  LEDGER_HOST_GRANT,
  LEDGER_GRANTS.read,
  LEDGER_GRANTS.write,
  LEDGER_GRANTS.publishSummary,
] as const;

export interface DaemonLedgerHostOptions {
  readonly dataRoot: string;
}

export interface DaemonLedgerHost {
  databaseMayExist(): Promise<boolean>;
  /** One storage contract call: its raw result, or the store's typed error. */
  callStore(method: string, args: unknown): Promise<unknown>;
  /** The daemon's own typed client over the same custody. */
  store(): LedgerStorageClient;
  journal(name: LedgerJournal): LedgerLifecycleIntentFile;
  close(): Promise<void>;
}

export function createDaemonLedgerHost({
  dataRoot,
}: DaemonLedgerHostOptions): DaemonLedgerHost {
  const custody = openLedgerStoreCustody({
    ledgerDir: join(dataRoot, 'ledger'),
    files: { renameWithRetry, flushDirectory },
  });
  let client: LedgerStorageClient | undefined;
  const callStore = async (method: string, args: unknown): Promise<unknown> => {
    const outcome = await custody.call(method, args);
    if (outcome.ok) return outcome.result;
    throw new LedgerStorageHostError(
      outcome.error.reason,
      outcome.error.message,
      outcome.error.details,
    );
  };
  return {
    databaseMayExist: () => custody.databaseMayExist(),
    callStore,
    store: (): LedgerStorageClient => {
      client ??= createWorkerLedgerStoreClient({ call: callStore });
      return client;
    },
    journal: (name) => custody.journal(name),
    close: (): Promise<void> => {
      custody.close();
      return Promise.resolve();
    },
  };
}

/** The runtime module serving main's database probe. */
export function createDaemonLedgerStoreModule(
  host: DaemonLedgerHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.ledger.store',
    plane: 'core',
    definitions: {
      queries: LEDGER_STORE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.ledger.store.exists': async () => ({
          mayExist: await host.databaseMayExist(),
        }),
      },
      instructions: {},
      streams: {},
    },
  });
}

export interface DaemonLedgerServiceOptions {
  /** The daemon's flag evaluator (`canopy-ledger-enabled`). */
  readonly isFlagEnabled: (key: string) => boolean;
  /**
   * The daemon's provisioned account (R4): its server ID, null when signed
   * out; throws when the account cannot be read.
   */
  readonly readAccountId: () => Promise<string | null>;
  /** The daemon's cloud custody, for the Feed's mirror reads (LG-4). */
  readonly requests?: () => CloudAccountRequestPort | undefined;
}

export interface DaemonLedgerService {
  readonly module: RuntimeModule;
  /** Main's answer to one read-back over the host channel (LG-3b1). */
  readonly ask: LedgerHostAsk;
  /** Reports a change to main on `core.ledger.changes` (LG-3b2). */
  readonly emit: (change: LedgerHostChange) => void;
  close(): void;
}

/** A forwarded call's caller, as main resolved it for that call. */
interface ForwardedCaller {
  readonly binding: LedgerCallerBinding;
  readonly interfaceKind: (typeof CANOPY_INTERFACE_KINDS)[number];
  readonly authorityId: string;
}

function parseForwardedCaller(
  json: string | undefined,
): ForwardedCaller | null {
  if (json === undefined) return null;
  try {
    const value = JSON.parse(json) as Partial<ForwardedCaller> | null;
    const binding = value?.binding;
    return typeof value?.authorityId === 'string' &&
      CANOPY_INTERFACE_KINDS.includes(value.interfaceKind as never) &&
      typeof binding?.role === 'string' &&
      // CAN-9905 sumpub: only the daemon binds a Summary publisher.
      binding.role !== 'summary_publisher' &&
      typeof binding.containerCreatedAt === 'string' &&
      typeof binding.container === 'object' &&
      typeof binding.actor === 'object'
      ? (value as ForwardedCaller)
      : null;
  } catch {
    return null;
  }
}

/**
 * The daemon's Agent Ledger service (CAN-9905 LG-3a, Ruling 16:18 UK Dec 14):
 * the nine `core.ledger.*` operations over the daemon's own store, and the
 * host channel through which it reads what only Electron main holds.
 *
 * Main forwards each call with the caller binding it resolved for that call
 * (`_meta.ledgerCallerBinding`, Q4). Only a caller holding
 * `core.ledger.host` (main's own connection) may forward one; any other
 * call has no binding, which the service refuses as forbidden.
 */
export function createDaemonLedgerService(
  host: DaemonLedgerHost,
  options: DaemonLedgerServiceOptions,
): DaemonLedgerService {
  const channel = createLedgerHostChannel();
  const agents = new LedgerPipelineAgentMirror();
  const bindings = new Map<string, LedgerCallerBinding>();
  const changeSinks = new Set<(change: LedgerHostChange) => void>();
  const emit = (change: LedgerHostChange): void =>
    changeSinks.forEach((sink) => sink(change));
  const ask = <T>(port: LedgerHostPort, args: unknown): Promise<T> =>
    channel.request(port, args) as Promise<T>;
  // Source reads of one search page share main's per-page cache.
  const pageKeys = new WeakMap<object, string>();
  const pageKey = (page: object): string => {
    let key = pageKeys.get(page);
    if (key === undefined) pageKeys.set(page, (key = randomUUID()));
    return key;
  };

  registerLedgerDelegateLineageSource((container, owner) =>
    ask<readonly string[]>('delegateLineage', { container, owner }),
  );
  registerLedgerNewDelegateSource((container, owner) =>
    ask<readonly LedgerLiveDelegate[]>('newDelegates', { container, owner }),
  );
  setLedgerPendingTitleScheduler((record): void =>
    emit({ kind: 'pendingTitle', ...record }),
  );
  // LG-3b1 gap fix 2: an owner commit runs only while main holds the
  // execution's own admission fence, leased across the boundary.
  const pipelineAgents: LedgerPipelineAgentSource = {
    list: (container, createdAt) => agents.list(container, createdAt),
    find: (agentSessionId) => agents.find(agentSessionId),
    withAdmission: <T>(executionId: string, fn: () => Promise<T>) =>
      agents.withAdmission(executionId, async (): Promise<T> => {
        const done: { value?: { readonly result: T }; error?: unknown } = {
          error: new Error('Main did not admit the execution'),
        };
        await withLedgerHostLease(
          ask,
          { kind: 'pipeline', key: { executionId } },
          async () => {
            try {
              done.value = { result: await fn() };
              done.error = undefined;
            } catch (error) {
              done.error = error;
              throw error;
            }
          },
        );
        if (done.value === undefined) throw done.error;
        return done.value.result;
      }),
  };

  const service: LedgerCoreService = createLedgerService({
    store: () => host.store(),
    isEnabled: () =>
      options.isFlagEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
    getAccountId: () => options.readAccountId().catch((): null => null),
    getGlobalAccountId: options.readAccountId,
    liveChats: (container) =>
      ask<readonly LedgerLiveChat[]>('liveChats', { container }),
    liveDelegates: (container) =>
      ask<readonly LedgerLiveDelegate[]>('liveDelegates', { container }).catch(
        (): readonly LedgerLiveDelegate[] => [],
      ),
    pipelineAgents,
    callerBindings: { resolve: (key) => bindings.get(key) },
    // Only the origin crosses, never the entry: the source is read in main.
    resolveSourceAvailability: ({ scope, subject, stored, page }) =>
      ask<LedgerSourceAvailability>('sourceAvailability', {
        scope: { container: scope.container, ledgerId: scope.ledgerId },
        kind: subject.kind,
        origin:
          subject.kind === 'entry' ? subject.entry.origin : subject.origin,
        stored,
        page: pageKey(page),
      }).catch((): LedgerSourceAvailability => stored),
    // LG-3b2: sync runs on this daemon; before it is configured, the
    // store's facts stand.
    syncStatus: {
      hold: async (scope) => desktopLedgerSyncStatus.hold(scope),
      audienceChangePending: async (scope) =>
        desktopLedgerSyncStatus.audienceChangePending(scope),
    },
    onEntryChanged: notifyLedgerEntryChanged,
  });
  // LG-3b1: every committed change, the service's and the session-end
  // sweep's, reaches main's views and sync.
  const stopEntryChanges = onLedgerEntryChanged((change): void =>
    emit({ kind: 'entry', ...change }),
  );
  // LG-3b2: how entries sync reaches main's views; a merged guest's scopes
  // moved, so every cached scope is looked up again.
  const stopSyncChanges = onLedgerSyncChanged((change): void => {
    if (change.kind === 'accounts_rebound') service.scopes.forgetAll();
    emit({ kind: 'sync', change });
  });
  // The lifecycle on this daemon purges and rebinds scopes in process, and
  // evicts the service's caches. Main's scope lookups are operations here
  // (LG-3b2), so main caches none.
  registerLedgerLifecycleCaches({
    forgetContainer: (container): void =>
      service.scopes.forgetContainer(container),
    forgetLedger: (ledgerId): void => service.actors.forgetLedger(ledgerId),
  });
  const feed = createDaemonLedgerFeed({
    host,
    service,
    bindings,
    ask,
    isEnabled: () =>
      options.isFlagEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
    requests: options.requests ?? ((): undefined => undefined),
  });

  /** Runs one forwarded call as the caller main bound for it. */
  const asForwarded =
    <P, R>(run: (params: P, context: CanopyHandlerContext) => R) =>
    (params: P, context: CanopyHandlerContext): R => {
      const forwarded = context.caller.grants.includes(LEDGER_HOST_GRANT)
        ? parseForwardedCaller(context.metadata.ledgerCallerBinding)
        : null;
      const key = randomUUID();
      if (forwarded !== null) bindings.set(key, forwarded.binding);
      const result = run(params, {
        ...context,
        caller: {
          ...context.caller,
          principalId: key,
          ...(forwarded === null
            ? {}
            : {
                interfaceKind: forwarded.interfaceKind,
                authorityId: forwarded.authorityId,
              }),
        },
      });
      const forget = (): boolean => bindings.delete(key);
      void Promise.resolve(result).then(forget, forget);
      return result;
    };
  const wrap = <
    H extends Record<string, (p: never, c: CanopyHandlerContext) => unknown>,
  >(
    handlers: H,
  ): H =>
    Object.fromEntries(
      Object.entries(handlers).map(([name, run]) => [name, asForwarded(run)]),
    ) as H;

  const store = (): LedgerStorageClient => host.store();
  const module = defineRuntimeModule({
    name: 'core.ledger',
    plane: 'core',
    definitions: {
      queries: {
        ...LEDGER_QUERY_DEFINITIONS,
        ...LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
        ...LEDGER_FEED_QUERY_DEFINITIONS,
      },
      instructions: {
        ...LEDGER_INSTRUCTION_DEFINITIONS,
        ...LEDGER_HOST_INSTRUCTION_DEFINITIONS,
        ...LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
        ...((typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
          ? LEDGER_E2E_INSTRUCTION_DEFINITIONS
          : {}) as typeof LEDGER_E2E_INSTRUCTION_DEFINITIONS),
      },
      streams: LEDGER_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        ...wrap(createCoreLedgerQueryHandlers(service)),
        ...feed.handlers,
        // LG-3b2: main's bookkeeping, on main's own connection only.
        'core.ledger.scope.get': async ({ lookup }) => {
          if (lookup.kind === 'global') {
            const accountId = await service.scopes.readGlobalAccountId();
            return {
              scope: await service.scopes.findGlobal(lookup.owner, accountId),
            };
          }
          if (lookup.kind === 'archived') {
            const createdAt = await resolveArchivedLedgerContainerCreatedAt(
              lookup.container,
              store(),
            );
            return {
              scope:
                createdAt === null
                  ? null
                  : await service.scopes.find(lookup.container, createdAt),
            };
          }
          const found = await store().getScope(lookup.ledgerId);
          return {
            scope:
              found === null
                ? null
                : {
                    ledgerId: found.scope.ledgerId,
                    authorityId: found.scope.authorityId,
                    container: found.scope.container,
                    containerCreatedAt: found.containerCreatedAt,
                    accountId: found.accountId,
                  },
          };
        },
        'core.ledger.pendingTitle.list': async () => ({
          records: await store().listPendingTitles(),
        }),
        'core.ledger.pendingTitle.read': async ({ ledgerId, entryId }) => {
          const [scope, result] = await Promise.all([
            store().getScope(ledgerId),
            store().getEntry({ ledgerId, entryId }),
          ]);
          return {
            entry:
              scope === null || result.titlePending !== true
                ? null
                : {
                    container: scope.scope.container,
                    entryId: result.entry.entryId,
                    content: result.entry.content,
                  },
          };
        },
        'core.ledger.summary.publishedKeys': async ({
          ledgerId,
          idempotencyKeys,
        }) => ({
          keys: await store().listReceiptKeys({
            ledgerId,
            operation: LEDGER_COMMAND_OPERATIONS.publishSummary,
            idempotencyKeys,
          }),
        }),
      },
      instructions: {
        ...wrap(createCoreLedgerInstructionHandlers(service)),
        // CAN-9905 sumpub (Ruling 21:35 Q2 UK Dec 14): the daemon binds the
        // Summary helper for this one publication; main names no role,
        // actor or binding.
        'core.ledger.summary.publishSnapshot': async (
          { container, containerCreatedAt, author, summary, _meta },
          context,
        ) => {
          const key = randomUUID();
          bindings.set(key, {
            bindingId: key,
            container,
            containerCreatedAt,
            actor: {
              kind: 'background',
              originKey: `summary:${summary.generationId}`,
              displayName: 'Summary',
            },
            role: 'summary_publisher',
            authorDetails: author,
            runtimeGeneration: 0,
            registeredAt: Date.now(),
            expiresAt: null,
          });
          try {
            return await service.publishSummary(
              { ...summary, _meta },
              {
                ...context,
                caller: {
                  ...context.caller,
                  principalId: key,
                  interfaceKind: 'daemon',
                },
              },
            );
          } finally {
            bindings.delete(key);
          }
        },
        'core.ledger.scope.resolve': async ({ target }) => ({
          scope:
            target.kind === 'global'
              ? await service.scopes.resolveGlobal(target.owner)
              : await service.scopes.resolve(
                  target.container,
                  target.containerCreatedAt,
                ),
        }),
        'core.ledger.pendingTitle.attempt': async ({ entryId }) => ({
          record: await store().recordPendingTitleAttempt({ entryId }),
        }),
        // The resolved title reaches sync here and main's views as a change.
        'core.ledger.pendingTitle.resolve': async ({ entryId, title }) => {
          const { resolved, entry } = await store().resolvePendingTitle({
            entryId,
            title,
          });
          if (!resolved || entry === null) return { resolved, entry: null };
          const { ledgerId, container } = entry.scope;
          notifyLedgerEntryChanged({
            container,
            ledgerId,
            entryId: entry.entryId,
            revision: entry.revision,
            titleResolved: true,
          });
          return {
            resolved,
            entry: {
              entryId: entry.entryId,
              revision: entry.revision,
              container,
            },
          };
        },
        ...((typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
          ? { 'core.ledger.e2e.handBack': e2eHandBack(store) }
          : {}) as {
          'core.ledger.e2e.handBack': ReturnType<typeof e2eHandBack>;
        }),
        ...channel.handlers.instructions,
        'core.ledger.pipelineAgents.replace': ({ generation, agents: list }) =>
          Promise.resolve({ applied: agents.replace(generation, list) }),
      },
      streams: {
        ...channel.handlers.streams,
        'core.ledger.changes': (_params, _context, sink) => {
          const forward = (change: LedgerHostChange): void => {
            if (sink.emit(change) === null) changeSinks.delete(forward);
          };
          changeSinks.add(forward);
          return Promise.resolve((): void => {
            changeSinks.delete(forward);
          });
        },
      },
    },
  });

  return {
    module,
    ask: (port, args) => channel.request(port, args),
    emit,
    close(): void {
      stopEntryChanges();
      stopSyncChanges();
      feed.close();
      channel.close();
      changeSinks.clear();
      setLedgerPendingTitleScheduler(undefined);
      registerLedgerDelegateLineageSource(undefined);
      registerLedgerNewDelegateSource(undefined);
    },
  };
}

interface E2eHandBackParams {
  readonly ledgerId: string;
  readonly entryId: string;
  readonly recipientOriginKey: string;
  readonly reason: LedgerLeftOpenReason;
}

/**
 * E2E builds only: hands an entry back to the recipient actor the seeding
 * read registered, through the store's session-end path, and reports it.
 */
function e2eHandBack(
  store: () => LedgerStorageClient,
): (params: E2eHandBackParams) => Promise<{ entry: LedgerEntry }> {
  return async (params: E2eHandBackParams) => {
    const { ledgerId, entryId } = params;
    const { entry } = await store().getEntry({ ledgerId, entryId });
    const recipient = (await store().listActors(ledgerId)).find(
      (actor) => actor.originKey === params.recipientOriginKey,
    );
    if (recipient === undefined)
      throw new Error('The Ledger recipient actor is unavailable.');
    const receipt = await store().handBackEntry({
      ledgerId,
      entryId,
      expectedRevision: entry.revision,
      endedActorId: entry.owner.actorId,
      newOwner: recipient.actor,
      transitionAt: new Date().toISOString(),
      reason: params.reason,
      idempotencyKey: `e2e:${randomUUID()}`,
    });
    if (receipt.changed) {
      const { container } = entry.scope;
      const { entryId: changed, revision } = receipt.entry;
      notifyLedgerEntryChanged({
        container,
        ledgerId,
        entryId: changed,
        revision,
      });
      for (const change of receipt.relatedChanges ?? [])
        notifyLedgerEntryChanged({ container, ledgerId, ...change });
    }
    return { entry: receipt.entry };
  };
}
