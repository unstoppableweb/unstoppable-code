import {
  CanopyClientError,
  type CanopyClient,
  type CanopyClientInstructionOptions,
  type CanopyClientQueryOptions,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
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
  type CatalogEntry,
  type CoreAgentDeferredToolsHostError,
  type CoreAgentDeferredToolsHostRequestPayload,
  type CoreAgentDeferredToolsHostRequestRespondParams,
  type CoreAgentDeferredToolsHostRequestsItem,
  type CoreAgentDeferredToolsHostResponsePayload,
  type DeferredToolsCatalogSnapshotEntry,
  type DeferredToolsLoadParamsSchema,
  type DeferredToolsProvider,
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

/*
 * `core.agent.deferredTools.*` over core-daemon (CAN-9909).
 *
 * Routes `core.agent.deferredTools.search` and `.load` through core-daemon on
 * darwin, linux, and win32 (see {@link DAEMON_DEFERRED_TOOLS_PLATFORMS}),
 * servicing host-owned catalog snapshot reads and CAN-4127 reload admissions
 * over the proven-peer `core.agent.deferredTools.hostRequests` reverse bridge.
 */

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

/** Whether deferred tools route to core-daemon on this host (CAN-9909). */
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

export type DeferredToolsHostRequestHandler = (
  payload: CoreAgentDeferredToolsHostRequestPayload,
  signal: AbortSignal,
) => Promise<CoreAgentDeferredToolsHostResponsePayload>;

export interface DaemonDeferredToolsRouteOptions {
  readonly connect: () => Promise<DeferredToolsDaemonClient>;
  readonly handleHostRequest?: DeferredToolsHostRequestHandler;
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

function projectCatalogEntryForProvider(
  entry: CatalogEntry,
  provider: DeferredToolsProvider,
): DeferredToolsCatalogSnapshotEntry | null {
  const content = entry.content;
  if (content.kind === 'skill') {
    if (!content.selectionRef) return null;
    return {
      kind: 'skill',
      name: entry.name,
      description: entry.description,
      ...(entry.sourceLabel !== undefined
        ? { sourceLabel: entry.sourceLabel }
        : {}),
      availability: entry.availability,
      selectionRef: content.selectionRef,
    };
  }
  if (content.kind === 'plugin') {
    const harness = content.harnesses?.[provider];
    if (!content.selectionRef || !harness) return null;
    return {
      kind: 'plugin',
      name: entry.name,
      description: entry.description,
      ...(entry.sourceLabel !== undefined
        ? { sourceLabel: entry.sourceLabel }
        : {}),
      availability: entry.availability,
      selectionRef: content.selectionRef,
      harness: {
        supported: harness.supported,
        enabled: harness.enabled,
        installed: harness.installed,
        members: harness.members.map((member) => ({
          kind: member.kind,
          name: member.name,
          description: member.description,
        })),
      },
    };
  }
  if (content.kind === 'mcp_server') {
    if (!content.selectionRef) return null;
    return {
      kind: 'mcp_server',
      name: entry.name,
      description: entry.description,
      ...(entry.sourceLabel !== undefined
        ? { sourceLabel: entry.sourceLabel }
        : {}),
      ...(content.configName !== undefined
        ? { configName: content.configName }
        : {}),
      ...(content.transport !== undefined
        ? { transport: content.transport }
        : {}),
      selectionRef: content.selectionRef,
    };
  }
  return null;
}

async function handleDesktopDeferredToolsHostRequest(
  payload: CoreAgentDeferredToolsHostRequestPayload,
  signal: AbortSignal,
): Promise<CoreAgentDeferredToolsHostResponsePayload> {
  if (payload.action === 'catalog.read') {
    const [
      { resolveEffectivePluginSelectionRefs },
      { getActiveDesktopRuntime },
    ] = await Promise.all([
      import('../plugins/plugin-resolver'),
      import('./desktop-runtime'),
    ]);
    const selections = payload.pluginSelections;
    const effective = await resolveEffectivePluginSelectionRefs({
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
      const mapped = projectCatalogEntryForProvider(entry, payload.provider);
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
    // Begin and finish are read-only compatibility: they report the reload
    // the coordinator drives and never advance it.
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
  const handleHostRequest =
    options.handleHostRequest ?? handleDesktopDeferredToolsHostRequest;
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
        void handleHostRequest(item.payload, controller.signal)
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

export function closeDaemonDeferredToolsRoute(): void {
  defaultRoute?.close();
  defaultRoute = undefined;
}
