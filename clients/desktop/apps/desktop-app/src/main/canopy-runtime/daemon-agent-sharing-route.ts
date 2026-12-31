import type { BrowserWindow } from 'electron';
import {
  CanopyClientError,
  type CanopyClient,
  type CanopyClientInstructionOptions,
  type CanopyClientQueryOptions,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_AGENT_SHARING_GRANTS,
  isCoreAgentSharingHostRequestWithdrawal,
  type CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
  type CORE_AGENT_SHARING_QUERY_DEFINITIONS,
  type CORE_AGENT_SHARING_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreAgentSharingCreateParams,
  type CoreAgentSharingDeleteParams,
  type CoreAgentSharingDeleteResult,
  type CoreAgentSharingGetParams,
  type CoreAgentSharingGetResult,
  type CoreAgentSharingHostRequestPayload,
  type CoreAgentSharingHostRequestsItem,
  type CoreAgentSharingHostResponsePayload,
  type CoreAgentSharingImportParams,
  type CoreAgentSharingImportResult,
  type CoreAgentSharingListParams,
  type CoreAgentSharingListResult,
  type CoreAgentSharingOrganizationCopyImportParams,
  type CoreAgentSharingOrganizationCopyRemoveParams,
  type CoreAgentSharingOrganizationCopyRemoveResult,
  type CoreAgentSharingOrganizationCopyUpdateParams,
  type CoreAgentSharingOrganizationCopyUpdateResult,
  type CoreAgentSharingPackageAnalyzeParams,
  type CoreAgentSharingPackageAnalyzeResult,
  type CoreAgentSharingPackageCancelAnalysisParams,
  type CoreAgentSharingPackageCancelAnalysisResult,
  type CoreAgentSharingPackageCommitParams,
  type CoreAgentSharingPackageCommitResult,
  type CoreAgentSharingPackageFinalizeImportParams,
  type CoreAgentSharingPackageFinalizeImportResult,
  type CoreAgentSharingPackageRollbackImportParams,
  type CoreAgentSharingPackageRollbackImportResult,
  type CoreAgentSharingPublicSharePublishParams,
  type CoreAgentSharingPublicSharePublishResult,
  type CoreAgentSharingPublicShareRevokeParams,
  type CoreAgentSharingPublicShareRevokeResult,
  type CoreAgentSharingShareDetailResult,
  type CoreAgentSharingUpdateParams,
} from '@canopy/protocol/canopy-core';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import { getMainWindow } from '../lib/main-window-focus';
import {
  agentSharingHostRequestsRevision,
  daemonReadsOperationHostErrors,
  operationHostError,
} from './daemon-agent-sharing-host-error';
import { carryDaemonError } from './daemon-error-carrier';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';

/*
 * `core.agentSharing.*` over core-daemon (CAN-9909).
 *
 * All 11 Agent sharing operations and the 2 reverse host-request operations
 * route through core-daemon on darwin, linux and Windows (see
 * {@link DAEMON_AGENT_SHARING_PLATFORMS}); there is no legacy Electron main
 * dual path:
 *   - core.agentSharing.list
 *   - core.agentSharing.get
 *   - core.agentSharing.create
 *   - core.agentSharing.update
 *   - core.agentSharing.delete
 *   - core.agentSharing.publicShare.publish
 *   - core.agentSharing.publicShare.revoke
 *   - core.agentSharing.import
 *   - core.agentSharing.package.analyze
 *   - core.agentSharing.package.cancelAnalysis
 *   - core.agentSharing.package.commit
 *   - core.agentSharing.hostRequests
 *   - core.agentSharing.hostRequest.respond
 */

/**
 * Platforms where Agent sharing is served by core-daemon. Every
 * `core.agentSharing.*` grant, including the `hostRequests` reverse bridge
 * that carries Cloud auth, is granted only to the proven desktop peer. On
 * Electron main mints its owner credential on every OS (CAN-5771 D19), so
 * Windows selects the same proven-peer daemon route as macOS and Linux.
 */
export const DAEMON_AGENT_SHARING_PLATFORMS: Readonly<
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

/** Whether Agent sharing routes to core-daemon on this host (CAN-5771 D19). */
export function selectDaemonAgentSharing(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_AGENT_SHARING_PLATFORMS[platform];
}

type AgentSharingCanopyClient = CanopyClient<
  typeof CORE_AGENT_SHARING_QUERY_DEFINITIONS,
  typeof CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
  typeof CORE_AGENT_SHARING_STREAM_DEFINITIONS
>;

/** The calls this route makes: a daemon connection or the in-process module. */
export type AgentSharingDaemonClient = Pick<
  AgentSharingCanopyClient,
  'query' | 'instruction' | 'openStream' | 'signal'
> &
  Partial<Pick<AgentSharingCanopyClient, 'manifest'>>;

export type AgentSharingHostRequestHandler = (
  payload: CoreAgentSharingHostRequestPayload,
  getWindow: () => BrowserWindow | null,
  signal: AbortSignal,
) => Promise<CoreAgentSharingHostResponsePayload>;

export interface DaemonAgentSharingRouteOptions {
  /** Acquires a connected daemon client for an Agent sharing call or host bridge. */
  readonly connect: () => Promise<AgentSharingDaemonClient>;
  /** Executes host requests received over `core.agentSharing.hostRequests`. */
  readonly handleHostRequest?: AgentSharingHostRequestHandler;
  /** Supplies the active window for OS/UI progress callbacks. */
  readonly getWindow?: () => BrowserWindow | null;
}

export interface DaemonAgentSharingRoute {
  list(
    params?: CoreAgentSharingListParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreAgentSharingListResult>;
  get(
    params: CoreAgentSharingGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreAgentSharingGetResult>;
  create(
    params: CoreAgentSharingCreateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingShareDetailResult>;
  update(
    params: CoreAgentSharingUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingShareDetailResult>;
  delete(
    params: CoreAgentSharingDeleteParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingDeleteResult>;
  publishPublicShare(
    params: CoreAgentSharingPublicSharePublishParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingPublicSharePublishResult>;
  revokePublicShare(
    params: CoreAgentSharingPublicShareRevokeParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingPublicShareRevokeResult>;
  importShared(
    params: CoreAgentSharingImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingImportResult>;
  importOrganizationAgent(
    params: CoreAgentSharingOrganizationCopyImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingImportResult>;
  updateOrganizationCopy(
    params: CoreAgentSharingOrganizationCopyUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingOrganizationCopyUpdateResult>;
  removeOrganizationCopy(
    params: CoreAgentSharingOrganizationCopyRemoveParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingOrganizationCopyRemoveResult>;
  analyzePackage(
    params: CoreAgentSharingPackageAnalyzeParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingPackageAnalyzeResult>;
  cancelPackageAnalysis(
    params: CoreAgentSharingPackageCancelAnalysisParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingPackageCancelAnalysisResult>;
  commitPackage(
    params: CoreAgentSharingPackageCommitParams,
    options?: CanopyClientInstructionOptions,
    getWindow?: () => BrowserWindow | null,
  ): Promise<CoreAgentSharingPackageCommitResult>;
  finalizePackageImport(
    params: CoreAgentSharingPackageFinalizeImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingPackageFinalizeImportResult>;
  rollbackPackageImport(
    params: CoreAgentSharingPackageRollbackImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreAgentSharingPackageRollbackImportResult>;
  /** Ensures the host-request reverse callback bridge is open on the daemon. */
  ensureHostBridge(): Promise<void>;
  /** Closes active host-request stream state owned by this route. */
  close(): void;
}

/**
 * The cloud's answer the daemon classified for an Agent sharing call
 * (core-runtime `toAgentSharingOperationError`): 404, 403, or 401 / no key.
 */
export type AgentSharingRefusal = 'not-found' | 'forbidden' | 'unauthenticated';

/**
 * A daemon Agent sharing error whose cloud answer is known (CAN-10125). It is
 * a plain `Error` with the same message and `name`; only `refusal` is added,
 * never `code` or `payload`, so IPC classification is unchanged.
 */
export class AgentSharingRefusalError extends Error {
  constructor(
    message: string,
    readonly refusal: AgentSharingRefusal,
  ) {
    super(message);
  }
}

/** Only these exact daemon `(kind, code)` pairs are a cloud answer. */
function agentSharingRefusal(
  payload: CanopyClientError['payload'],
): AgentSharingRefusal | undefined {
  if (
    payload.kind === 'not_found' &&
    payload.code === 'core.agentSharing.notFound'
  )
    return 'not-found';
  if (payload.code !== 'core.agentSharing.unauthorized') return undefined;
  if (payload.kind === 'permission_denied') return 'forbidden';
  if (payload.kind === 'unauthenticated') return 'unauthenticated';
  return undefined;
}

/**
 * A desktop host step's outage or missing service the daemon rebuilt
 * (CAN-10577): IPC presents these by code, status, retry and effects.
 */
const AGENT_SHARING_HOST_SERVICE_CODES: ReadonlySet<string> = new Set([
  'core.agentSharing.hostServiceUnavailable',
  'core.agentSharing.hostServiceUnavailableNotRetried',
  'core.agentSharing.hostServiceNotOffered',
]);

/**
 * Unwraps a daemon protocol error into a plain `Error` preserving the legacy
 * IPC error message contract expected by renderer and main callers. A cloud
 * refusal keeps its typed outcome (`AgentSharingRefusalError`); a host step's
 * outage keeps its payload on the IPC marker, never as `code` or `payload`
 * (CAN-10577); every other daemon error stays an untyped message.
 */
export function unwrapAgentSharingError(error: unknown): never {
  if (error instanceof CanopyClientError) {
    const refusal = agentSharingRefusal(error.payload);
    if (refusal !== undefined)
      throw new AgentSharingRefusalError(error.payload.message, refusal);
    const unwrapped = new Error(error.payload.message);
    throw error.payload.code !== undefined &&
      AGENT_SHARING_HOST_SERVICE_CODES.has(error.payload.code)
      ? markIpcOperationPayload(
          carryDaemonError(unwrapped, error),
          error.payload,
        )
      : unwrapped;
  }
  throw error;
}

/**
 * Returns true only when a daemon RPC error is guaranteed to have failed
 * before any Cloud publication write could have been sent. Lost replies,
 * disconnects, timeouts, and unknown errors return false so share handlers
 * preserve an uncertain (`commitState: 'unknown'`) failure instead of enabling
 * duplicate publication.
 */
export function isDefinitelyPreWriteAgentSharingError(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) {
    return false;
  }
  const kind = error.payload.kind;
  return (
    kind === 'invalid_argument' ||
    kind === 'permission_denied' ||
    kind === 'unauthenticated' ||
    kind === 'not_found'
  );
}

export function createDaemonAgentSharingRoute(
  options: DaemonAgentSharingRouteOptions,
): DaemonAgentSharingRoute {
  const defaultGetWindow = options.getWindow ?? getMainWindow;
  const windowStack: Array<() => BrowserWindow | null> = [];
  const currentGetWindow = (): BrowserWindow | null => {
    const top = windowStack[windowStack.length - 1];
    return top ? top() : defaultGetWindow();
  };
  let closed = false;
  let opening: Promise<AgentSharingDaemonClient> | undefined;
  let activeBridge:
    | {
        readonly client: AgentSharingDaemonClient;
        readonly handle: CanopyClientStreamHandle<
          CoreAgentSharingHostRequestsItem,
          unknown
        >;
        readonly cleanup: () => void;
      }
    | undefined;
  const inFlightRequests = new Map<string, AbortController>();

  const defaultHandleHostRequest = async (
    client: AgentSharingDaemonClient,
    payload: CoreAgentSharingHostRequestPayload,
    getWindow: () => BrowserWindow | null,
    signal: AbortSignal,
  ): Promise<CoreAgentSharingHostResponsePayload> => {
    const { executeAgentSharingHostRequest } =
      await import('./daemon-agent-sharing-host');
    return executeAgentSharingHostRequest(payload, {
      getWindow,
      signal,
      readsOperationErrors: daemonReadsOperationHostErrors(client.manifest),
      finalizePackagedImport: ({ importToken, installedSkillNames }) =>
        client.instruction(
          'core.agentSharing.package.finalizeImport',
          {
            importToken,
            installedSkillNames: [...installedSkillNames],
          },
          { signal },
        ),
      rollbackPackagedImport: async ({ importToken }) => {
        const sendRollback = async (
          target: AgentSharingDaemonClient,
        ): Promise<void> => {
          await target.instruction(
            'core.agentSharing.package.rollbackImport',
            { importToken },
            { signal: target.signal },
          );
        };
        if (client.signal.aborted) {
          const freshClient = await options.connect();
          await sendRollback(freshClient);
          return;
        }
        try {
          await sendRollback(client);
        } catch (error) {
          if (
            client.signal.aborted ||
            !(error instanceof CanopyClientError) ||
            error.payload.kind === 'unavailable' ||
            error.payload.kind === 'cancelled'
          ) {
            const freshClient = await options.connect();
            await sendRollback(freshClient);
            return;
          }
          throw error;
        }
      },
    });
  };

  const detachBridge = (): void => {
    const current = activeBridge;
    activeBridge = undefined;
    current?.cleanup();
    for (const controller of Array.from(inFlightRequests.values())) {
      controller.abort();
    }
    inFlightRequests.clear();
  };

  async function ensureConnectedWithHostBridge(): Promise<AgentSharingDaemonClient> {
    if (closed) {
      throw new Error('Agent sharing daemon route is closed.');
    }
    if (activeBridge && !activeBridge.client.signal.aborted) {
      return activeBridge.client;
    }
    opening ??= (async (): Promise<AgentSharingDaemonClient> => {
      detachBridge();
      const client = await options.connect();
      if (closed || client.signal.aborted) {
        throw new Error('Agent sharing daemon connection is closed.');
      }
      const handle = await client.openStream(
        'core.agentSharing.hostRequests',
        // This host reads plugin pins (CAN-10044); say so only to a daemon
        // whose schema admits it (protocol rule 5).
        agentSharingHostRequestsRevision(client.manifest) >= 2
          ? { cursor: null, pinnedPluginRefs: true }
          : { cursor: null },
      );
      if (closed || client.signal.aborted) {
        handle.close();
        throw new Error('Agent sharing daemon connection closed during open.');
      }
      const onAbort = (): void => {
        if (activeBridge?.handle === handle) {
          detachBridge();
        }
      };
      client.signal.addEventListener('abort', onAbort, { once: true });
      const unsubscribeFrames = handle.onFrame((frame) => {
        if (activeBridge?.handle !== handle) return;
        if (frame.kind === 'end') {
          detachBridge();
          return;
        }
        const item = frame.item;
        if (isCoreAgentSharingHostRequestWithdrawal(item)) {
          const controller = inFlightRequests.get(item.requestId);
          if (controller) {
            inFlightRequests.delete(item.requestId);
            controller.abort();
          }
          return;
        }
        const controller = new AbortController();
        inFlightRequests.set(item.requestId, controller);
        const executeRequest = options.handleHostRequest
          ? options.handleHostRequest(
              item.payload,
              currentGetWindow,
              controller.signal,
            )
          : defaultHandleHostRequest(
              client,
              item.payload,
              currentGetWindow,
              controller.signal,
            );
        void executeRequest
          .catch(
            (error): CoreAgentSharingHostResponsePayload => ({
              ok: false,
              // Compatibility debt (CAN-10577): an older daemon gets `plain`.
              error: (daemonReadsOperationHostErrors(client.manifest)
                ? operationHostError(error, false)
                : undefined) ?? {
                kind: 'plain',
                message:
                  error instanceof Error
                    ? error.message
                    : 'Agent sharing host request failed.',
              },
            }),
          )
          .then(async (response) => {
            inFlightRequests.delete(item.requestId);
            if (controller.signal.aborted || client.signal.aborted) return;
            await client
              .instruction(
                'core.agentSharing.hostRequest.respond',
                { requestId: item.requestId, response },
                { signal: client.signal },
              )
              .catch(() => undefined);
          });
      });
      activeBridge = {
        client,
        handle,
        cleanup: (): void => {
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
    list: async (params = {}, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.query('core.agentSharing.list', params, callOptions);
    },
    get: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.query('core.agentSharing.get', params, callOptions);
    },
    create: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.create',
        params,
        callOptions,
      );
    },
    update: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.update',
        params,
        callOptions,
      );
    },
    delete: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.delete',
        params,
        callOptions,
      );
    },
    publishPublicShare: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.publicShare.publish',
        params,
        callOptions,
      );
    },
    revokePublicShare: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.publicShare.revoke',
        params,
        callOptions,
      );
    },
    importShared: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.import',
        params,
        callOptions,
      );
    },
    importOrganizationAgent: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.organizationCopy.import',
        params,
        callOptions,
      );
    },
    updateOrganizationCopy: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.organizationCopy.update',
        params,
        callOptions,
      );
    },
    removeOrganizationCopy: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.organizationCopy.remove',
        params,
        callOptions,
      );
    },
    analyzePackage: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.package.analyze',
        params,
        callOptions,
      );
    },
    cancelPackageAnalysis: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.package.cancelAnalysis',
        params,
        callOptions,
      );
    },
    commitPackage: async (params, callOptions, getWindow) => {
      if (getWindow) windowStack.push(getWindow);
      try {
        const client = await ensureConnectedWithHostBridge();
        return await client.instruction(
          'core.agentSharing.package.commit',
          params,
          callOptions,
        );
      } finally {
        if (getWindow) {
          const idx = windowStack.lastIndexOf(getWindow);
          if (idx >= 0) windowStack.splice(idx, 1);
        }
      }
    },
    finalizePackageImport: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.package.finalizeImport',
        params,
        callOptions,
      );
    },
    rollbackPackageImport: async (params, callOptions) => {
      const client = await ensureConnectedWithHostBridge();
      return client.instruction(
        'core.agentSharing.package.rollbackImport',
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

async function connectDesktopAgentSharingClient(): Promise<AgentSharingDaemonClient> {
  const context = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:agent-sharing',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_AGENT_SHARING_GRANTS.read,
      CORE_AGENT_SHARING_GRANTS.write,
      CORE_AGENT_SHARING_GRANTS.host,
    ],
  };
  const session = await getElectronDaemonConnections().get(
    caller,
    daemonOwner.signal,
  );
  return session.client;
}

function connectUnsupportedPlatformAgentSharingClient(): Promise<AgentSharingDaemonClient> {
  return Promise.reject(
    new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'Agent sharing requires core-daemon on this platform.',
      retry: { kind: 'never' },
    }),
  );
}

let defaultRoute: DaemonAgentSharingRoute | undefined;

export function getDaemonAgentSharingRoute(): DaemonAgentSharingRoute {
  defaultRoute ??= createDaemonAgentSharingRoute({
    connect: selectDaemonAgentSharing()
      ? connectDesktopAgentSharingClient
      : connectUnsupportedPlatformAgentSharingClient,
  });
  return defaultRoute;
}

/** Test-only seam for injecting a route backed by a live test daemon. */
export function setDaemonAgentSharingRouteForTests(
  route: DaemonAgentSharingRoute | undefined,
): void {
  defaultRoute?.close();
  defaultRoute = route;
}
