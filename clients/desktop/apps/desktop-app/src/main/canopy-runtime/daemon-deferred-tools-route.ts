import {
  CanopyClientError,
  type CanopyClient,
  type CanopyClientInstructionOptions,
  type CanopyClientQueryOptions,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { deferredToolsCatalogEntry } from '@canopy/core-runtime/node/agent/deferred-tools/catalog-logic';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  isCoreAgentDeferredToolsHostRequestWithdrawal,
  type CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
  type CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
  type CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
  type CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  type CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreAgentDeferredToolsHostError,
  type CoreAgentDeferredToolsHostRequestPayload,
  type CoreAgentDeferredToolsHostRequestRespondParams,
  type CoreAgentDeferredToolsHostRequestsItem,
  type CoreAgentDeferredToolsHostResponsePayload,
  type DeferredToolsCatalogSnapshotEntry,
  type DeferredToolsLoadParamsSchema,
  type DeferredToolsReloadAck,
  type DeferredToolsReloadCancelParams,
  type DeferredToolsReloadStatusParams,
  type DeferredToolsReport,
  type DeferredToolsSearchParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';

export const DAEMON_DEFERRED_TOOLS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonDeferredTools(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_DEFERRED_TOOLS_PLATFORMS[platform];
}

export type DeferredToolsSearchParams = z.output<
  typeof DeferredToolsSearchParamsSchema
>;
export type DeferredToolsLoadParams = z.output<
  typeof DeferredToolsLoadParamsSchema
>;

export type DeferredToolsDaemonClient = Pick<
  CanopyClient<
    typeof CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
    typeof CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS &
      typeof CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS &
      typeof CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
    typeof CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS
  >,
  'query' | 'instruction' | 'openStream' | 'signal'
>;

export interface DaemonDeferredToolsRouteOptions {
  readonly connect: () => Promise<DeferredToolsDaemonClient>;
}

export interface DaemonDeferredToolsRoute {
  search(
    params: DeferredToolsSearchParams,
    options?: CanopyClientQueryOptions,
  ): Promise<DeferredToolsReport>;
  load(
    params: DeferredToolsLoadParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<DeferredToolsReport>;
  reloadBegin(
    params: DeferredToolsReloadStatusParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<DeferredToolsReloadAck>;
  reloadFinish(
    params: DeferredToolsReloadStatusParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<DeferredToolsReloadAck>;
  reloadCancel(
    params: DeferredToolsReloadCancelParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<DeferredToolsReloadAck>;
  ensureHostBridge(): Promise<void>;
  close(): void;
}

const DEFERRED_TOOLS_CATALOG_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-agent-deferred-tools',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.search],
};

async function handleDesktopDeferredToolsHostRequest(
  payload: CoreAgentDeferredToolsHostRequestPayload,
  signal: AbortSignal,
): Promise<CoreAgentDeferredToolsHostResponsePayload> {
  if (payload.action === 'catalog.read') {
    const [{ resolveDeferredToolSelections }, { getActiveDesktopRuntime }] =
      await Promise.all([
        import('../deferred-tools/selections'),
        import('./desktop-runtime'),
      ]);
    const selections = payload.pluginSelections;
    const effective = await resolveDeferredToolSelections({
      collectionIds: selections?.collectionIds ?? [],
      skillRefs: selections?.skillRefs ?? [],
      pluginRefs: selections?.pluginRefs ?? [],
      ...(selections?.mcpServerRefs
        ? {
            mcpServerRefs: selections.mcpServerRefs.map((ref) => ({
              serverId: ref.serverId,
              configId: ref.configId,
              ...(ref.owner?.type === 'organization'
                ? { owner: ref.owner }
                : {}),
            })),
          }
        : {}),
    });
    const { entries } = await getActiveDesktopRuntime().query(
      'core.catalog.snapshot.get',
      {
        scope: {},
        kinds: ['skill', 'plugin', 'mcp_server'],
        includeUnavailable: true,
      },
      { caller: DEFERRED_TOOLS_CATALOG_CALLER, signal },
    );
    const projected: DeferredToolsCatalogSnapshotEntry[] = [];
    for (const entry of entries) {
      const mapped = deferredToolsCatalogEntry(entry, payload.provider);
      if (mapped) projected.push(mapped);
    }
    return {
      action: 'catalog.read',
      entries: projected,
      effectiveSelections: {
        skillRefs: effective.skillRefs.map(({ sourceId, skillName }) => ({
          sourceId,
          skillName,
        })),
        pluginRefs: effective.pluginRefs.map(
          ({ marketplaceId, pluginName }) => ({
            marketplaceId,
            pluginName,
          }),
        ),
        mcpServerRefs: effective.mcpServerRefs.map(
          ({ serverId, configId }) => ({
            serverId,
            configId,
          }),
        ),
      },
    };
  }

  const { deferredToolsReloadCoordinator } =
    await import('../deferred-tools/reload-coordinator');
  if (payload.action === 'reload.begin' || payload.action === 'reload.finish') {
    const ack = deferredToolsReloadCoordinator.status({
      scope: {
        projectId: payload.recipient.workspaceId,
        worktreeId: payload.recipient.worktreeId,
        chatId: payload.recipient.chatId,
      },
      toolCallId: payload.toolCallId,
      requestId: payload.requestId,
    });
    return payload.action === 'reload.begin'
      ? { action: 'reload.begin', ack }
      : { action: 'reload.finish', ack };
  }
  if (payload.action === 'reload.cancel') {
    const ack = deferredToolsReloadCoordinator.cancel({
      scope: {
        projectId: payload.recipient.workspaceId,
        worktreeId: payload.recipient.worktreeId,
        chatId: payload.recipient.chatId,
      },
      toolCallId: payload.toolCallId,
      requestId: payload.requestId,
      ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
    });
    return { action: 'reload.cancel', ack };
  }
  const { assertDeferredToolsUsable } =
    await import('../deferred-tools/selections');
  await assertDeferredToolsUsable(payload.additions);
  signal.throwIfAborted();
  const admission = await deferredToolsReloadCoordinator.request({
    scope: {
      projectId: payload.recipient.workspaceId,
      worktreeId: payload.recipient.worktreeId,
      chatId: payload.recipient.chatId,
    },
    toolCallId: payload.toolCallId,
    ...(payload.providerType ? { providerType: payload.providerType } : {}),
    ...(payload.interfaceMode ? { interfaceMode: payload.interfaceMode } : {}),
    ...(payload.assistantMode ? { assistantMode: payload.assistantMode } : {}),
    additions: payload.additions,
    enabledResources: [...payload.enabledResources],
  });
  return {
    action: 'reload.request',
    admission,
  };
}

function serializeHostError(error: unknown): CoreAgentDeferredToolsHostError {
  if (error instanceof CanopyOperationError) {
    const kind =
      error.payload.kind === 'invalid_argument' ||
      error.payload.kind === 'failed_precondition' ||
      error.payload.kind === 'unavailable' ||
      error.payload.kind === 'permission_denied'
        ? error.payload.kind
        : 'internal';
    return {
      kind,
      ...(error.payload.code ? { code: error.payload.code } : {}),
      message: error.payload.message || 'Deferred tools host request failed.',
    };
  }
  return {
    kind: 'internal',
    message:
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : 'Deferred tools host request failed.',
  };
}

export function createDaemonDeferredToolsRoute(
  options: DaemonDeferredToolsRouteOptions,
): DaemonDeferredToolsRoute {
  let closed = false;
  let opening: Promise<DeferredToolsDaemonClient> | undefined;
  let activeBridge:
    | {
        readonly client: DeferredToolsDaemonClient;
        readonly handle: CanopyClientStreamHandle<
          CoreAgentDeferredToolsHostRequestsItem,
          unknown
        >;
        readonly cleanup: () => void;
      }
    | undefined;
  const inFlightRequests = new Map<string, AbortController>();

  const detachBridge = (): void => {
    const current = activeBridge;
    activeBridge = undefined;
    current?.cleanup();
    for (const controller of Array.from(inFlightRequests.values())) {
      controller.abort();
    }
    inFlightRequests.clear();
  };

  async function ensureConnectedWithHostBridge(): Promise<DeferredToolsDaemonClient> {
    if (closed) {
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'Deferred tools daemon route is closed.',
        retry: { kind: 'never' },
      });
    }
    if (activeBridge && !activeBridge.client.signal.aborted) {
      return activeBridge.client;
    }
    opening ??= (async (): Promise<DeferredToolsDaemonClient> => {
      detachBridge();
      const client = await options.connect();
      if (closed || client.signal.aborted) {
        throw new CanopyClientError({
          kind: 'unavailable',
          message: 'Deferred tools daemon connection is closed.',
          retry: { kind: 'same_request' },
        });
      }
      const handle = await client.openStream(
        'core.agent.deferredTools.hostRequests',
        { cursor: null },
      );
      if (closed || client.signal.aborted) {
        handle.close();
        throw new CanopyClientError({
          kind: 'unavailable',
          message: 'Deferred tools daemon connection closed during open.',
          retry: { kind: 'same_request' },
        });
      }
      let detached = false;
      const onAbort = (): void => {
        if (!detached) detachBridge();
      };
      client.signal.addEventListener('abort', onAbort, { once: true });
      const unsubscribeFrames = handle.onFrame((frame) => {
        if (detached) return;
        if (frame.kind === 'end') {
          detachBridge();
          return;
        }
        const item = frame.item;
        if (isCoreAgentDeferredToolsHostRequestWithdrawal(item)) {
          const controller = inFlightRequests.get(item.requestId);
          if (controller) {
            inFlightRequests.delete(item.requestId);
            controller.abort();
          }
          return;
        }
        const controller = new AbortController();
        inFlightRequests.set(item.requestId, controller);
        void handleDesktopDeferredToolsHostRequest(
          item.payload,
          controller.signal,
        )
          .then(
            (
              value,
            ): CoreAgentDeferredToolsHostRequestRespondParams['outcome'] => ({
              ok: true,
              value,
            }),
            (
              error,
            ): CoreAgentDeferredToolsHostRequestRespondParams['outcome'] => ({
              ok: false,
              error: serializeHostError(error),
            }),
          )
          .then(async (outcome) => {
            inFlightRequests.delete(item.requestId);
            if (controller.signal.aborted || client.signal.aborted) return;
            await client
              .instruction(
                'core.agent.deferredTools.hostRequest.respond',
                { requestId: item.requestId, outcome },
                { signal: client.signal },
              )
              .catch(() => undefined);
          });
      });
      activeBridge = {
        client,
        handle,
        cleanup: (): void => {
          detached = true;
          client.signal.removeEventListener('abort', onAbort);
          unsubscribeFrames();
          handle.close();
        },
      };
      return client;
    })().finally(() => {
      opening = undefined;
    });
    return opening;
  }

  return {
    search: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.query(
        'core.agent.deferredTools.search',
        params,
        callOptions,
      );
    },
    load: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agent.deferredTools.load',
        params,
        callOptions,
      );
    },
    reloadBegin: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agent.deferredTools.reload.begin',
        params,
        callOptions,
      );
    },
    reloadFinish: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agent.deferredTools.reload.finish',
        params,
        callOptions,
      );
    },
    reloadCancel: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agent.deferredTools.reload.cancel',
        params,
        callOptions,
      );
    },
    ensureHostBridge: async () => {
      await ensureConnectedWithHostBridge();
    },
    close() {
      closed = true;
      detachBridge();
    },
  };
}

const daemonOwner = new AbortController();

async function connectDesktopDeferredToolsClient(): Promise<DeferredToolsDaemonClient> {
  const context = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:deferred-tools',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_AGENT_DEFERRED_TOOLS_GRANTS.search,
      CORE_AGENT_DEFERRED_TOOLS_GRANTS.load,
      CORE_AGENT_DEFERRED_TOOLS_GRANTS.host,
    ],
  };
  const session = await getElectronDaemonConnections().get(
    caller,
    daemonOwner.signal,
  );
  return session.client;
}

function connectUnsupportedPlatformDeferredToolsClient(): Promise<DeferredToolsDaemonClient> {
  return Promise.reject(
    new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'Deferred tools require core-daemon on this platform.',
      retry: { kind: 'never' },
    }),
  );
}

let defaultRoute: DaemonDeferredToolsRoute | undefined;

export function getDaemonDeferredToolsRoute(): DaemonDeferredToolsRoute {
  defaultRoute ??= createDaemonDeferredToolsRoute({
    connect: selectDaemonDeferredTools()
      ? connectDesktopDeferredToolsClient
      : connectUnsupportedPlatformDeferredToolsClient,
  });
  return defaultRoute;
}
