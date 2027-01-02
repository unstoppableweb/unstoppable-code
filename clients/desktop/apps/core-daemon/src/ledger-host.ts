import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { LEDGER_E2E_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/ledger/e2e-operations';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  createCanopyDispatcher,
  defineRuntimeModule,
  type CanopyDispatcher,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  LedgerCallerBindingRegistry,
  type LedgerCallerBinding,
} from '@canopy/core-runtime/node/ledger/caller-bindings';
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
import { readLedgerContainerLiveChats } from '@canopy/core-runtime/node/ledger/actor-directory';
import {
  createLedgerService,
  setLedgerPendingTitleScheduler,
  type LedgerCoreService,
} from '@canopy/core-runtime/node/ledger/service';
import {
  createLedgerSourceResolver,
  type LedgerSourceStores,
} from '@canopy/core-runtime/node/ledger/source-resolver';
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
  LEDGER_SCHEMA_REVISIONS,
  LEDGER_STORE_GRANT,
  type LedgerHostChange,
  type LedgerHostPort,
  LEDGER_STORE_QUERY_DEFINITIONS,
  type LedgerJournal,
  type LedgerEntry,
  type LedgerLeftOpenReason,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { createDaemonLedgerFeed } from './ledger-feed';
import { withLedgerHostLease, type LedgerHostAsk } from './ledger-lifecycle';
import type { DaemonLedgerDelegates } from './ledger-delegates';
import type { DaemonLedgerLocalReads } from './ledger-local-reads';

declare const __CANOPY_E2E__: boolean | undefined;

export const CORE_LEDGER_STORE_CALLER_GRANTS = [LEDGER_STORE_GRANT] as const;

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
  callStore(method: string, args: unknown): Promise<unknown>;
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
  readonly delegates?: () => DaemonLedgerDelegates | undefined;
  readonly isFlagEnabled: (key: string) => boolean;
  readonly readAccountId: () => Promise<string | null>;
  readonly requests?: () => CloudAccountRequestPort | undefined;
  readonly readWorkNames?: DaemonLedgerLocalReads['workNames'];
  readonly sourceStores?: LedgerSourceStores;
}

function pipelineDispatcher(
  service: LedgerCoreService,
): CanopyDispatcher<
  typeof LEDGER_QUERY_DEFINITIONS,
  typeof LEDGER_INSTRUCTION_DEFINITIONS
> {
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: LEDGER_QUERY_DEFINITIONS,
      instructions: LEDGER_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: createCoreLedgerQueryHandlers(service),
      instructions: createCoreLedgerInstructionHandlers(service),
      streams: {},
    },
  });
}

export interface DaemonLedgerService {
  readonly pipeline: {
    readonly registry: LedgerCallerBindingRegistry;
    readonly scopes: LedgerCoreService['scopes'];
    readonly dispatcher: ReturnType<typeof pipelineDispatcher>;
    readonly enabled: () => boolean;
    readonly local: <T>(run: () => T) => T;
  };
  readonly module: RuntimeModule;
  readonly ask: LedgerHostAsk;
  readonly emit: (change: LedgerHostChange) => void;
  close(): void;
}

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

export function createDaemonLedgerService(
  host: DaemonLedgerHost,
  options: DaemonLedgerServiceOptions,
): DaemonLedgerService {
  const channel = createLedgerHostChannel();
  const registry = new LedgerCallerBindingRegistry();
  let closed = false;
  const detached = new AsyncLocalStorage<boolean>();
  const agents = new LedgerPipelineAgentMirror();
  const bindings = new Map<string, LedgerCallerBinding>();
  const changeSinks = new Set<(change: LedgerHostChange) => void>();
  const emit = (change: LedgerHostChange): void =>
    changeSinks.forEach((sink) => sink(change));
  const ask = <T>(port: LedgerHostPort, args: unknown): Promise<T> =>
    detached.getStore()
      ? Promise.reject(new Error('No desktop owner answers this step.'))
      : (channel.request(port, args) as Promise<T>);
  const sources =
    options.sourceStores && createLedgerSourceResolver(options.sourceStores);

  registerLedgerDelegateLineageSource((container, owner) => {
    const owned = options.delegates?.();
    return owned
      ? owned.lineage(container, owner)
      : ask<readonly string[]>('delegateLineage', { container, owner });
  });
  registerLedgerNewDelegateSource(
    (container, owner) =>
      options.delegates?.()?.takingOver(container, owner) ??
      ask<readonly LedgerLiveDelegate[]>('newDelegates', { container, owner }),
  );
  setLedgerPendingTitleScheduler((record): void =>
    emit({ kind: 'pendingTitle', ...record }),
  );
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
    getAccountId: () =>
      detached.getStore()
        ? options.readAccountId()
        : options.readAccountId().catch((): null => null),
    getGlobalAccountId: options.readAccountId,
    liveChats: readLedgerContainerLiveChats,
    liveDelegates: (container) =>
      (
        options.delegates?.()?.live(container) ??
        ask<readonly LedgerLiveDelegate[]>('liveDelegates', { container })
      ).catch((): readonly LedgerLiveDelegate[] => []),
    pipelineAgents,
    callerBindings: {
      resolve: (key) => bindings.get(key) ?? registry.resolve(key),
    },
    ...(sources && {
      resolveSourceAvailability: sources.availability,
      resolveSource: sources.source,
    }),
    syncStatus: {
      hold: async (scope) => desktopLedgerSyncStatus.hold(scope),
      audienceChangePending: async (scope) =>
        desktopLedgerSyncStatus.audienceChangePending(scope),
    },
    onEntryChanged: notifyLedgerEntryChanged,
  });
  const stopEntryChanges = onLedgerEntryChanged((change): void =>
    emit({ kind: 'entry', ...change }),
  );
  const stopSyncChanges = onLedgerSyncChanged((change): void => {
    if (change.kind === 'accounts_rebound') service.scopes.forgetAll();
    emit({ kind: 'sync', change });
  });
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
    ...(options.readWorkNames && { readWorkNames: options.readWorkNames }),
  });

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
    schemaRevisions: LEDGER_SCHEMA_REVISIONS,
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
    pipeline: {
      registry,
      scopes: service.scopes,
      dispatcher: pipelineDispatcher(service),
      enabled: () =>
        !closed &&
        options.isFlagEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
      local: (run) => detached.run(true, run),
    },
    ask: (port, args) => channel.request(port, args),
    emit,
    close(): void {
      closed = true;
      registry.revokeWhere(() => true);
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
