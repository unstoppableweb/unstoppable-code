import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  createCorePipelineDefinitionHandlers,
  pipelineDefinitionError,
  type CorePipelineDefinitionHandlers,
  type CorePipelineDefinitionHost,
  type CorePipelineDefinitionReplayControls,
  type PipelineDefinitionReplayReceipt,
  type PipelineDefinitionService,
  type PipelineDefinitionWriteOperation,
} from '@canopy/core-runtime/node/pipeline';
import type {
  CanopyCallerDescriptor,
  PipelineDefinitionUpsertResult,
} from '@canopy/protocol/canopy-core';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import { consumeAgentPlace, type AgentPlace } from './agent-place';
import type { DaemonPipelineDefinitionRoute } from './daemon-pipeline-definition-route';
import {
  assertInterfaceDelete,
  sendRuntimeDefinitionWrite,
  type DefinitionInstructionOptions,
  type PipelineDefinitionWriteOperation as RoutedWriteOperation,
  type PipelineDefinitionWriteRoute,
} from './pipeline-definition-dispatch';
import { routedRemoteImports } from '../pipelines/installed-definition-writes';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

let desktopService: Promise<PipelineDefinitionService> | undefined;

type OwnerMetadataRead = 'core.pipeline.definition.metadata.read';

/**
 * Main's `core.pipeline.definition.*` handlers. Main never serves the
 * owner's metadata read (CAN-9910 O3a): the daemon does, to main's owner
 * session, and main's own reads stay local until O3a-R sends them there.
 */
export type DesktopPipelineDefinitionHandlers = Omit<
  CorePipelineDefinitionHandlers,
  'queries'
> & {
  readonly queries: Omit<
    CorePipelineDefinitionHandlers['queries'],
    OwnerMetadataRead
  >;
};

function withoutOwnerMetadataRead(
  handlers: CorePipelineDefinitionHandlers,
): DesktopPipelineDefinitionHandlers {
  const { 'core.pipeline.definition.metadata.read': daemonOnly, ...queries } =
    handlers.queries;
  void daemonOnly;
  return { ...handlers, queries };
}

// Loaded on the first call: the sources import the pipeline, cloud and
// sidebar modules, which import back into the runtime.
export const desktopPipelineDefinitionHost: CorePipelineDefinitionHost = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  beforeAdmitWrite: async (operation): Promise<void> => {
    if (operation === 'core.pipeline.definition.import') {
      const { whenPipelineInstallsRecovered } =
        await import('../pipelines/pipeline-install-intents');
      await whenPipelineInstallsRecovered();
    }
  },
  load: () => {
    desktopService ??=
      import('../pipelines/core-pipeline-definition-sources').then((module) =>
        module.createDesktopPipelineDefinitionService(),
      );
    return desktopService;
  },
};

/**
 * Which of `definitionIds` an agent calling from `place` may not see
 * (CAN-4551); without a place, every owned workflow.
 */
export type AgentHiddenPipelines = (
  definitionIds: readonly string[],
  place: AgentPlace | undefined,
) => Promise<ReadonlySet<string>>;

const desktopAgentHiddenPipelines: AgentHiddenPipelines = async (
  definitionIds,
  place,
) => {
  const { agentHiddenOwnedPipelineIds } =
    await import('../automations/owned-pipeline');
  // Without the calling chat's place, no project grants access.
  return agentHiddenOwnedPipelineIds(definitionIds, {
    projectId: place?.workspaceId ?? '',
    worktreeId: place?.worktreeId ?? '',
  });
};

/** Agents call core as `mcp` principals; the window and Portal never do. */
const isAgentCaller = (caller: CanopyCallerDescriptor): boolean =>
  caller.interfaceKind === 'mcp';

/**
 * Which ids an agent caller may not see, checked against the place main set
 * for the dispatch (CAN-6032). The call's `scope` names the sources to read,
 * never the agent's place; an agent read without a place sees no owned
 * workflow.
 */
async function hiddenForCaller(
  hiddenFromAgents: AgentHiddenPipelines,
  caller: CanopyCallerDescriptor,
  definitionIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!isAgentCaller(caller)) return new Set();
  return hiddenFromAgents(definitionIds, consumeAgentPlace(caller));
}

/**
 * `core.pipeline.definition.*` handlers over the desktop's sources. Pipelines
 * an Orchestrator automation owns stay hidden from agent callers as missing,
 * exactly as from the agent tools before (CAN-4551, CAN-5991); the window
 * still reads them.
 */
export function createCorePipelineDefinitionAdapter(
  host: CorePipelineDefinitionHost = desktopPipelineDefinitionHost,
  hiddenFromAgents: AgentHiddenPipelines = desktopAgentHiddenPipelines,
): DesktopPipelineDefinitionHandlers {
  const handlers = withoutOwnerMetadataRead(
    createCorePipelineDefinitionHandlers(host),
  );
  const list = handlers.queries['core.pipeline.definition.list'];
  const get = handlers.queries['core.pipeline.definition.get'];
  const upsert = handlers.instructions['core.pipeline.definition.upsert'];
  const remove = handlers.instructions['core.pipeline.definition.delete'];
  const importDef = handlers.instructions['core.pipeline.definition.import'];
  return {
    ...handlers,
    instructions: {
      ...handlers.instructions,
      'core.pipeline.definition.upsert': (params, context) =>
        params.definitionId !== null && params.definitionId !== undefined
          ? withPipelineScheduleGuard(params.definitionId, () =>
              Promise.resolve(upsert(params, context)),
            )
          : upsert(params, context),
      'core.pipeline.definition.delete': (params, context) =>
        guardedDelete(params, () => Promise.resolve(remove(params, context))),
      'core.pipeline.definition.import': (params, context) =>
        params.definitionId !== null && params.definitionId !== undefined
          ? withPipelineScheduleGuard(params.definitionId, () =>
              Promise.resolve(importDef(params, context)),
            )
          : importDef(params, context),
    },
    queries: {
      ...handlers.queries,
      'core.pipeline.definition.get': async (params, context) => {
        if (
          (
            await hiddenForCaller(hiddenFromAgents, context.caller, [
              params.definitionId,
            ])
          ).has(params.definitionId)
        )
          throw pipelineDefinitionError(
            'core.pipeline.definitionNotFound',
            `Workflow not found: ${params.definitionId}`,
          );
        return get(params, context);
      },
      'core.pipeline.definition.list': async (params, context) => {
        const result = await list(params, context);
        const hidden = await hiddenForCaller(
          hiddenFromAgents,
          context.caller,
          result.items.map((item) => item.definitionId),
        );
        return hidden.size === 0
          ? result
          : {
              ...result,
              items: result.items.filter(
                (item) => !hidden.has(item.definitionId),
              ),
            };
      },
    },
  };
}

function writeOptions(
  context: Parameters<ListHandler>[1],
  params: { readonly _meta: { readonly idempotencyKey: string } },
): DefinitionInstructionOptions {
  const { idempotencyKey, deadlineAt } = context.metadata;
  return {
    signal: context.signal,
    ...(context.markDispatched && { markDispatched: context.markDispatched }),
    metadata: {
      idempotencyKey: idempotencyKey ?? params._meta.idempotencyKey,
      ...(deadlineAt && { deadlineAt }),
    },
  };
}

function guardedDelete<T>(
  params: Parameters<
    CorePipelineDefinitionHandlers['instructions']['core.pipeline.definition.delete']
  >[0],
  run: () => Promise<T>,
): Promise<T> {
  assertInterfaceDelete(params);
  return withPipelineScheduleGuard(params.definitionId, run);
}

function asOperationError(error: unknown): never {
  throw error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function receiptKey(
  operation: PipelineDefinitionWriteOperation,
  key: string,
): string {
  return `${operation}\0${key}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function narrowReplayReceipt(
  raw: Record<string, unknown> & {
    readonly kind: 'definition' | 'enablement' | 'result' | 'superseded';
  },
): PipelineDefinitionReplayReceipt {
  if (raw.kind === 'superseded') return { kind: 'superseded' };
  if (raw.kind === 'result') {
    if (!isRecord(raw.result))
      throw pipelineDefinitionError(
        'core.pipeline.sourceUnavailable',
        'Daemon returned a malformed result receipt.',
      );
    return { kind: 'result', result: raw.result };
  }
  if (
    typeof raw.definitionId !== 'string' ||
    typeof raw.revision !== 'number'
  ) {
    throw pipelineDefinitionError(
      'core.pipeline.sourceUnavailable',
      'Daemon returned a malformed definition receipt.',
    );
  }
  const optional = {
    ...(typeof raw.checksum === 'string' && { checksum: raw.checksum }),
    ...(typeof raw.sourceDefinitionId === 'string' && {
      sourceDefinitionId: raw.sourceDefinitionId,
    }),
    ...(typeof raw.remoteVersion === 'string' && {
      remoteVersion: raw.remoteVersion,
    }),
  };
  if (raw.kind === 'enablement') {
    if (typeof raw.enabled !== 'boolean')
      throw pipelineDefinitionError(
        'core.pipeline.sourceUnavailable',
        'Daemon returned a malformed enablement receipt.',
      );
    return {
      kind: 'enablement',
      definitionId: raw.definitionId,
      revision: raw.revision,
      enabled: raw.enabled,
      ...optional,
    };
  }
  return {
    kind: 'definition',
    definitionId: raw.definitionId,
    revision: raw.revision,
    ...(typeof raw.enabled === 'boolean' && { enabled: raw.enabled }),
    ...optional,
  };
}

/**
 * `core.pipeline.definition.*` handlers backed by `core-daemon` (CAN-9910,
 * CAN-5092 S1b, CAN-7524). Every read, write and receipt operation runs over
 * the daemon route with no in-process definitions writer fallback. Agent
 * visibility filtering (CAN-4551) and schedule guards stay enforced around the
 * routed calls.
 */
export function createDaemonCorePipelineDefinitionAdapter(
  route: DaemonPipelineDefinitionRoute,
  hiddenFromAgents: AgentHiddenPipelines = desktopAgentHiddenPipelines,
): DesktopPipelineDefinitionHandlers {
  const confirmedReceipts = new Set<string>();
  const replays: CorePipelineDefinitionReplayControls = {
    recordRecoveredReceipt: async (input) => {
      const idempotencyKey = randomUUID();
      try {
        await route.receiptRecordRecovered(
          {
            operation: input.operation,
            key: input.key,
            fingerprint: input.fingerprint,
            receipt: input.receipt,
            ...(input.pinnedUntilPromoted === true && {
              pinnedUntilPromoted: true,
            }),
            _meta: { idempotencyKey },
          },
          { metadata: { idempotencyKey } },
        );
        confirmedReceipts.add(receiptKey(input.operation, input.key));
      } catch (error) {
        asOperationError(error);
      }
    },
    unpinPromotedReceipt: async (operation, key) => {
      const idempotencyKey = randomUUID();
      try {
        const result = await route.receiptUnpin(
          { operation, key, _meta: { idempotencyKey } },
          { metadata: { idempotencyKey } },
        );
        return result.unpinned;
      } catch (error) {
        asOperationError(error);
      }
    },
    isReceiptStored: (operation, key) =>
      confirmedReceipts.has(receiptKey(operation, key)),
    getReceipt: async (operation, key) => {
      try {
        const result = await route.receiptGet({ operation, key });
        if (result.status === 'found') {
          confirmedReceipts.add(receiptKey(operation, key));
          return {
            status: 'found',
            fingerprint: result.fingerprint,
            receipt: narrowReplayReceipt(result.receipt),
          };
        }
        return result;
      } catch (error) {
        asOperationError(error);
      }
    },
  };
  // CAN-9910 O3a: the daemon serves this to main's owner session alone.
  const metadataOwnerOnly = (): never => {
    throw pipelineDefinitionError(
      'core.pipeline.sourceUnavailable',
      'Workflow metadata is served to the app only.',
    );
  };
  return {
    queries: {
      'core.pipeline.definition.list': async (params, context) => {
        let result: Awaited<ReturnType<DaemonPipelineDefinitionRoute['list']>>;
        try {
          result = await route.list(params, { signal: context.signal });
        } catch (error) {
          asOperationError(error);
        }
        const hidden = await hiddenForCaller(
          hiddenFromAgents,
          context.caller,
          result.items.map((item) => item.definitionId),
        );
        return hidden.size === 0
          ? result
          : {
              ...result,
              items: result.items.filter(
                (item) => !hidden.has(item.definitionId),
              ),
            };
      },
      'core.pipeline.definition.get': async (params, context) => {
        if (
          (
            await hiddenForCaller(hiddenFromAgents, context.caller, [
              params.definitionId,
            ])
          ).has(params.definitionId)
        )
          throw pipelineDefinitionError(
            'core.pipeline.definitionNotFound',
            `Workflow not found: ${params.definitionId}`,
          );
        try {
          return await route.get(params, { signal: context.signal });
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.validate': async (params, context) => {
        try {
          return await route.validate(params, { signal: context.signal });
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.receipt.get': async (params, context) => {
        try {
          return await route.receiptGet(params, { signal: context.signal });
        } catch (error) {
          asOperationError(error);
        }
      },
    },
    instructions: {
      'core.pipeline.definition.metadata.update': metadataOwnerOnly,
      'core.pipeline.definition.upsert': (params, context) => {
        const run = async (): ReturnType<
          DaemonPipelineDefinitionRoute['upsert']
        > => {
          try {
            const result = await route.upsert(
              params,
              writeOptions(context, params),
            );
            if (params.ownerReceipt) {
              confirmedReceipts.add(
                receiptKey(
                  'core.pipeline.definition.upsert',
                  params.ownerReceipt.key,
                ),
              );
            }
            return result;
          } catch (error) {
            asOperationError(error);
          }
        };
        return params.definitionId !== null && params.definitionId !== undefined
          ? withPipelineScheduleGuard(params.definitionId, run)
          : run();
      },
      'core.pipeline.definition.delete': (params, context) =>
        guardedDelete(params, async () => {
          try {
            return await route.delete(params, writeOptions(context, params));
          } catch (error) {
            asOperationError(error);
          }
        }),
      'core.pipeline.definition.duplicate': async (params, context) => {
        try {
          return await route.duplicate(params, writeOptions(context, params));
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.setEnabled': async (params, context) => {
        try {
          return await route.setEnabled(params, writeOptions(context, params));
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.import': (params, context) => {
        const run = async (): ReturnType<
          DaemonPipelineDefinitionRoute['import']
        > => {
          try {
            const result = await route.import(
              params,
              writeOptions(context, params),
            );
            if (params.ownerReceipt) {
              confirmedReceipts.add(
                receiptKey(
                  'core.pipeline.definition.import',
                  params.ownerReceipt.key,
                ),
              );
            }
            return result;
          } catch (error) {
            asOperationError(error);
          }
        };
        return params.definitionId !== null && params.definitionId !== undefined
          ? withPipelineScheduleGuard(params.definitionId, run)
          : run();
      },
      'core.pipeline.definition.remote.set': async (params, context) => {
        try {
          if (!route.remoteSet)
            throw pipelineDefinitionError(
              'core.pipeline.sourceUnavailable',
              'This host cannot record share links.',
            );
          return await route.remoteSet(params, writeOptions(context, params));
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.remote.clear': async (params, context) => {
        try {
          if (!route.remoteClear)
            throw pipelineDefinitionError(
              'core.pipeline.sourceUnavailable',
              'This host cannot record share links.',
            );
          return await route.remoteClear(params, writeOptions(context, params));
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.receipt.unpin': async (params, context) => {
        try {
          return await route.receiptUnpin(
            params,
            writeOptions(context, params),
          );
        } catch (error) {
          asOperationError(error);
        }
      },
      'core.pipeline.definition.receipt.recordRecovered': async (
        params,
        context,
      ) => {
        try {
          const result = await route.receiptRecordRecovered(
            params,
            writeOptions(context, params),
          );
          confirmedReceipts.add(receiptKey(params.operation, params.key));
          return result;
        } catch (error) {
          asOperationError(error);
        }
      },
    },
    replays,
  };
}

/**
 * What main answers a definition read the daemon can't serve (CAN-9910):
 * main keeps no copy of the definitions to read instead.
 */
export const DAEMON_PIPELINE_DEFINITION_READS_UNAVAILABLE =
  "The background service is unavailable, so workflows can't be read.";

function readsUnavailable(cause?: unknown): CanopyOperationError {
  return pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    DAEMON_PIPELINE_DEFINITION_READS_UNAVAILABLE,
    cause,
  );
}

/**
 * A daemon read that fails closed: the daemon's typed refusal keeps its
 * code, and a daemon that is off here or unreachable is refused by name.
 */
function daemonRead<Params, Context, Result>(
  route: DaemonPipelineDefinitionRoute,
  read: (params: Params, context: Context) => Result | Promise<Result>,
): (params: Params, context: Context) => Promise<Result> {
  return async (params, context) => {
    // The route serves every definition operation on a host it serves on.
    if (!route.serves('upsert')) throw readsUnavailable();
    try {
      return await read(params, context);
    } catch (error) {
      if (
        error instanceof CanopyOperationError ||
        error instanceof CanopyClientError
      )
        throw error;
      throw readsUnavailable(error);
    }
  };
}

/**
 * Main's `core.pipeline.definition.*` handlers once the daemon owns the
 * definitions (CAN-7524, CAN-9910): the daemon is their only writer and
 * serves every list, read and validation, asking main for the sources only
 * main reads (curated, shared and project) and which stored rows it shows.
 * Main keeps no copy and fails closed when the daemon can't serve. A run
 * owner's read stays on main's sources until the import slice moves it. An
 * import of a remote runs in main, which reads and prepares the remote, and
 * its one definition write is the prepared import it sends to the daemon.
 * Every other write, and every receipt, goes to the daemon.
 */
export function createRoutedCorePipelineDefinitionAdapter(options: {
  readonly route: DaemonPipelineDefinitionRoute;
  /** The route main's own writes take, which carries a prepared import. */
  readonly writeRoute: () => PipelineDefinitionWriteRoute | null;
  readonly hiddenFromAgents?: AgentHiddenPipelines;
  /** Main's handlers over its own sources; the desktop's by default. */
  readonly local?: DesktopPipelineDefinitionHandlers;
}): DesktopPipelineDefinitionHandlers {
  const hiddenFromAgents =
    options.hiddenFromAgents ?? desktopAgentHiddenPipelines;
  const local =
    options.local ??
    createCorePipelineDefinitionAdapter(
      desktopPipelineDefinitionHost,
      hiddenFromAgents,
    );
  const daemon = createDaemonCorePipelineDefinitionAdapter(
    options.route,
    hiddenFromAgents,
  );
  /*
   * A write main's runtime runs for a caller goes on main's write route,
   * registered as main's own writes are (CAN-9910). An agent's write is
   * refused: only main's workflow tools record its author and mark its
   * content for review, and the route would send it as main.
   */
  const routedWrite = async <Result>(
    operation: RoutedWriteOperation,
    context: Parameters<ListHandler>[1],
    params: { readonly _meta: { readonly idempotencyKey: string } },
    send: (
      route: PipelineDefinitionWriteRoute,
      callOptions: Parameters<PipelineDefinitionWriteRoute['upsert']>[1],
    ) => Promise<Result>,
  ): Promise<Result> => {
    if (isAgentCaller(context.caller))
      throw pipelineDefinitionError(
        'core.pipeline.sourceUnavailable',
        "An agent changes workflows through its workflow tools, which record the agent's authorship.",
      );
    return sendRuntimeDefinitionWrite(
      options.writeRoute(),
      operation,
      context.metadata.idempotencyKey ?? params._meta.idempotencyKey,
      send,
      context,
    );
  };
  const importLocally = local.instructions['core.pipeline.definition.import'];
  const importOnDaemon = daemon.instructions['core.pipeline.definition.import'];
  const getOnDaemon = daemonRead(
    options.route,
    daemon.queries['core.pipeline.definition.get'],
  );
  return {
    queries: {
      ...daemon.queries,
      'core.pipeline.definition.list': daemonRead(
        options.route,
        daemon.queries['core.pipeline.definition.list'],
      ),
      // A run owner's read needs the owner read grant, which no daemon
      // session holds; it stays on main's sources until the import slice.
      'core.pipeline.definition.get': (params, context) =>
        params.owner === undefined
          ? getOnDaemon(params, context)
          : local.queries['core.pipeline.definition.get'](params, context),
      'core.pipeline.definition.validate': daemonRead(
        options.route,
        daemon.queries['core.pipeline.definition.validate'],
      ),
    },
    instructions: {
      ...daemon.instructions,
      'core.pipeline.definition.upsert': (params, context) => {
        const run = (): Promise<PipelineDefinitionUpsertResult> =>
          routedWrite('upsert', context, params, (route, callOptions) =>
            route.upsert(params, callOptions),
          );
        return params.definitionId !== null && params.definitionId !== undefined
          ? withPipelineScheduleGuard(params.definitionId, run)
          : run();
      },
      'core.pipeline.definition.delete': (params, context) =>
        guardedDelete(params, () =>
          routedWrite('delete', context, params, (route, callOptions) =>
            route.delete(params, callOptions),
          ),
        ),
      'core.pipeline.definition.duplicate': (params, context) =>
        routedWrite('duplicate', context, params, (route, callOptions) =>
          route.duplicate(params, callOptions),
        ),
      'core.pipeline.definition.setEnabled': (params, context) =>
        routedWrite('setEnabled', context, params, (route, callOptions) =>
          route.setEnabled(params, callOptions),
        ),
      'core.pipeline.definition.remote.set': (params, context) =>
        routedWrite('remoteSet', context, params, (route, callOptions) => {
          if (!route.remoteSet) throw unservedShareLinks();
          return route.remoteSet(params, callOptions);
        }),
      'core.pipeline.definition.remote.clear': (params, context) =>
        routedWrite('remoteClear', context, params, (route, callOptions) => {
          if (!route.remoteClear) throw unservedShareLinks();
          return route.remoteClear(params, callOptions);
        }),
      'core.pipeline.definition.import': async (params, context) => {
        // Already prepared: only its write is left, which the daemon makes.
        if (params.prepared !== undefined)
          return importOnDaemon(params, context);
        // Under an install main runs, whose routed import carries the write.
        if (routedRemoteImports.getStore() !== undefined)
          return importLocally(params, context);
        const route = options.writeRoute();
        if (!route?.serves('import') || !route.preparedImports)
          throw pipelineDefinitionError(
            'core.pipeline.sourceUnavailable',
            'The background service cannot install workflows yet.',
          );
        // Nothing is read or staged for a daemon that can't take it.
        await route.preparedImports(context.signal);
        return routedRemoteImports.run(
          { route, params, delivery: context },
          () => Promise.resolve(importLocally(params, context)),
        );
      },
    },
    replays: daemon.replays,
  };
}

function unservedShareLinks(): CanopyOperationError {
  return pipelineDefinitionError(
    'core.pipeline.sourceUnavailable',
    'This host cannot record share links.',
  );
}

type ListHandler =
  CorePipelineDefinitionHandlers['queries']['core.pipeline.definition.list'];
