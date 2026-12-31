import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import {
  INSTALLED_ITEM_HOST_GRANT,
  InstalledItemHostRequestSchema,
  InstalledItemUninstallCommittedSchema,
  type CanopyCallerDescriptor,
  type CatalogMcpServerDeleteProjectOwner,
  type InstalledItemHostCallback,
  type InstalledItemHostRequest,
  type InstalledItemHostResponse,
  type InstalledItemUninstallCommitted,
  type InstalledItemUninstallInitiator,
} from '@canopy/protocol/canopy-core';
import type {
  InstalledItemMutationResult,
  UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

const OP_UNINSTALL = 'core.catalog.installedItems.uninstall' as const;
const OP_FINISH = 'core.catalog.installedItems.finishDeviceMcpRemoval' as const;
const OP_HOST_REQUESTS = 'core.catalog.installedItems.hostRequests' as const;
const OP_RESPOND = 'core.catalog.installedItems.hostRequest.respond' as const;
const OP_CALLBACK = 'core.catalog.installedItems.hostRequest.callback' as const;

const UNINSTALL_DEADLINE_MS = 30 * 60_000;
const HOST_REPLY_DEADLINE_MS = 30_000;

type Connection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type Client = Connection['client'];

const owner = new AbortController();

export const DAEMON_INSTALLED_ITEM_UNINSTALL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

function platformRoutes(): boolean {
  try {
    return (
      DAEMON_INSTALLED_ITEM_UNINSTALL_PLATFORMS[
        hostPlatformOperatingSystem()
      ] === true
    );
  } catch {
    return false;
  }
}

export function installedItemUninstallUnavailableError(): Error {
  return classifyError(
    new Error(INSTALLED_ITEM_UNINSTALL_UNAVAILABLE_MESSAGE),
    'external.service_unavailable',
  );
}

export const INSTALLED_ITEM_UNINSTALL_UNAVAILABLE_MESSAGE =
  "Couldn't reach the app's background service, so nothing was uninstalled. Try again.";
export const INSTALLED_ITEM_UNINSTALL_UNCERTAIN_MESSAGE =
  'The background service stopped answering, so this uninstall may be incomplete. Retry to reconcile it.';

class InstalledItemUninstallOutage extends Error {
  constructor(readonly sent: boolean) {
    super(
      sent
        ? INSTALLED_ITEM_UNINSTALL_UNCERTAIN_MESSAGE
        : INSTALLED_ITEM_UNINSTALL_UNAVAILABLE_MESSAGE,
    );
    this.name = 'InstalledItemUninstallOutage';
  }
}

function outageResult(
  target: InstalledItemMutationResult['removed'][number],
  outage: InstalledItemUninstallOutage,
): InstalledItemMutationResult {
  return {
    success: false,
    removed: [],
    errors: [
      {
        target,
        code: 'uninstall_incomplete',
        message: outage.message,
        retryable: true,
      },
    ],
    snapshot: { items: [] },
  };
}

const admissions = new Map<string, () => Promise<void>>();

export async function runRegisteredAdmission(id: string): Promise<void> {
  const check = admissions.get(id);
  if (check === undefined)
    throw new Error(
      'No installed-item uninstall is waiting on this admission.',
    );
  await check();
}

interface MainAdmission {
  readonly validateCurrent: () => Promise<void>;
  readonly scope: WorkspaceContext | null;
  readonly strictRevision: boolean;
  readonly recheck: boolean;
}

async function admitOnMain(
  request: UninstallInstalledItemRequest,
): Promise<MainAdmission> {
  const [
    { installedItemMutationAdmission, unscopedInstalledItemMutationAdmission },
    { getWorkspaceScopingContext },
  ] = await Promise.all([
    import('../installed-items/installed-item-admission'),
    import('./workspace-context-service'),
  ]);
  const { expectedWorkspaceRevision, expectedAccountEpoch } = request;
  const hostDerived = request.context === undefined;
  const context = request.context ?? getWorkspaceScopingContext();
  const admission =
    context === undefined
      ? await unscopedInstalledItemMutationAdmission(
          expectedWorkspaceRevision,
          expectedAccountEpoch,
        )
      : await installedItemMutationAdmission(
          context,
          expectedWorkspaceRevision,
          expectedAccountEpoch,
          hostDerived,
        );
  return {
    validateCurrent: admission.validateCurrent,
    scope: context ?? null,
    strictRevision:
      expectedWorkspaceRevision !== undefined ||
      (context !== undefined && hostDerived),
    recheck: false,
  };
}

async function signedInAccountId(): Promise<string | null> {
  const { getWorkspaceContextService } =
    await import('./workspace-context-service');
  return getWorkspaceContextService().accountId();
}

async function acquire(): Promise<Connection> {
  if (!platformRoutes() || getElectronDaemonHealth().isLatched())
    throw installedItemUninstallUnavailableError();
  let files: Awaited<ReturnType<typeof getElectronDaemonFilesContext>>;
  try {
    files = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const { authorityId, canonicalDataRoot } = files;
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw installedItemUninstallUnavailableError();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:installed-items',
    authorityId,
    interfaceKind: 'desktop',
    grants: [INSTALLED_ITEM_HOST_GRANT],
  };
  const connection = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (isAdmittedAnotherBuildDaemon(connection.client.identity))
    throw installedItemUninstallUnavailableError();
  return connection;
}

interface Bridge {
  readonly connection: Connection;
  readonly close: () => void;
}
let bridge: Bridge | undefined;
let opening: Promise<void> | undefined;

async function serve(
  client: Client,
  request: InstalledItemHostRequest,
): Promise<void> {
  let response: InstalledItemHostResponse;
  try {
    const handlers =
      await import('../installed-items/installed-item-host-handlers');
    response = await handlers.respondToInstalledItemHostRequest(
      request,
      async (callback: InstalledItemHostCallback): Promise<void> => {
        await client.instruction(
          OP_CALLBACK,
          { requestId: request.requestId, callback },
          {
            metadata: {
              deadlineAt: new Date(
                Date.now() + UNINSTALL_DEADLINE_MS,
              ).toISOString(),
            },
          },
        );
      },
    );
  } catch {
    response = {
      ok: false,
      failure: { message: 'The installed-item host is unavailable.' },
    };
  }
  await client
    .instruction(
      OP_RESPOND,
      { requestId: request.requestId, response },
      {
        metadata: {
          deadlineAt: new Date(
            Date.now() + HOST_REPLY_DEADLINE_MS,
          ).toISOString(),
        },
      },
    )
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[installed-items] Could not answer a host request',
        error instanceof Error ? error.name : 'unknown',
      );
    });
}

async function ensureBridge(connection: Connection): Promise<void> {
  const client = connection.client;
  if (
    bridge?.connection === connection &&
    !connection.signal.aborted &&
    !client.signal.aborted
  )
    return;
  if (opening) {
    await opening;
    if (bridge?.connection === connection && !client.signal.aborted) return;
  }
  const open = (async (): Promise<void> => {
    bridge?.close();
    bridge = undefined;
    const handle = await client.openStream(OP_HOST_REQUESTS, { cursor: null });
    const detach = (): void => {
      if (bridge?.connection === connection) {
        bridge.close();
        bridge = undefined;
      }
    };
    connection.signal.addEventListener('abort', detach, { once: true });
    client.signal.addEventListener('abort', detach, { once: true });
    handle.onFrame((frame) => {
      if (frame.kind !== 'item') {
        detach();
        return;
      }
      const parsed = InstalledItemHostRequestSchema.safeParse(frame.item);
      if (parsed.success) void serve(client, parsed.data);
    });
    bridge = {
      connection,
      close: (): void => {
        connection.signal.removeEventListener('abort', detach);
        client.signal.removeEventListener('abort', detach);
        handle.close();
      },
    };
  })();
  opening = open;
  try {
    await open;
  } finally {
    if (opening === open) opening = undefined;
  }
}

function refusal(error: unknown): unknown {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload === undefined) return error;
  const details = payload.details as { reason?: unknown } | undefined;
  if (details?.reason === 'state_changed')
    return classifyError(new Error(payload.message), 'external.state_changed');
  return error;
}

async function onDaemon<T>(
  operation: typeof OP_UNINSTALL | typeof OP_FINISH,
  call: (client: Client) => Promise<unknown>,
  parse: (value: unknown) => T,
): Promise<T> {
  let connection: Connection;
  try {
    connection = await acquire();
    if (
      !connection.client.manifest.has('operations', operation) ||
      !connection.client.manifest.has('streams', OP_HOST_REQUESTS)
    )
      throw installedItemUninstallUnavailableError();
    await ensureBridge(connection);
  } catch (error) {
    if (
      daemonUnreachableReason(error) !== null ||
      readErrorClassification(error)?.code === 'external.service_unavailable'
    )
      throw new InstalledItemUninstallOutage(false);
    throw error;
  }
  try {
    return parse(await call(connection.client));
  } catch (error) {
    if (daemonUnreachableReason(error) !== null)
      throw new InstalledItemUninstallOutage(true);
    throw refusal(error);
  }
}

function deadline(): { metadata: { deadlineAt: string } } {
  return {
    metadata: {
      deadlineAt: new Date(Date.now() + UNINSTALL_DEADLINE_MS).toISOString(),
    },
  };
}

async function settle(
  committed: InstalledItemUninstallCommitted,
  admission?: MainAdmission,
): Promise<InstalledItemMutationResult> {
  const { installedItemService } =
    await import('../installed-items/installed-item-service');
  return installedItemService.settleUninstall(
    committed,
    admission && {
      requestedScope: admission.scope,
      validateCurrent: admission.validateCurrent,
    },
  );
}

async function withAdmission<T>(
  admission: MainAdmission | undefined,
  run: (
    wire:
      | {
          admissionId: string;
          accountId: string | null;
          scope: WorkspaceContext | null;
          strictRevision: boolean;
          recheck: boolean;
        }
      | undefined,
  ) => Promise<T>,
): Promise<T> {
  if (admission === undefined) return run(undefined);
  const admissionId = randomUUID();
  admissions.set(admissionId, admission.validateCurrent);
  try {
    return await run({
      admissionId,
      accountId: await signedInAccountId(),
      scope: admission.scope,
      strictRevision: admission.strictRevision,
      recheck: admission.recheck,
    });
  } finally {
    admissions.delete(admissionId);
  }
}

async function openSkillHost(): Promise<void> {
  try {
    const { openSkillHostBridge } = await import('./daemon-skill-write-route');
    await openSkillHostBridge();
  } catch (error) {
    logMainProcessWarn(
      '[installed-items] Could not open the skill host for a scope check',
      error instanceof Error ? error.name : 'unknown',
    );
  }
}

export interface InstalledItemUninstallCall {
  readonly request: UninstallInstalledItemRequest;
  readonly initiator: InstalledItemUninstallInitiator;
  readonly assertCanRemove?: () => void;
  readonly agentAdmission?: {
    readonly validateCurrent: () => Promise<void>;
    readonly requestedScope?: WorkspaceContext | null;
    readonly projectOwner?: CatalogMcpServerDeleteProjectOwner;
  };
  readonly rollbackSnapshotId?: string;
}

export async function uninstallInstalledItemOnDaemon(
  call: InstalledItemUninstallCall,
): Promise<InstalledItemMutationResult> {
  const agent = call.agentAdmission;
  const admission: MainAdmission | undefined =
    call.rollbackSnapshotId !== undefined
      ? undefined
      : agent
        ? {
            validateCurrent: agent.validateCurrent,
            scope: agent.requestedScope ?? call.request.context ?? null,
            strictRevision: false,
            recheck: true,
          }
        : await admitOnMain(call.request);
  const { target, companions, context: requestedContext } = call.request;
  const request = {
    target,
    ...(companions !== undefined && { companions }),
    ...(requestedContext !== undefined && { context: requestedContext }),
  };
  return withAdmission(admission, async (wire) => {
    let committed: InstalledItemUninstallCommitted;
    try {
      committed = await onDaemon(
        OP_UNINSTALL,
        async (client) => {
          if (target.kind === 'skill' && wire?.scope) await openSkillHost();
          call.assertCanRemove?.();
          return client.instruction(
            OP_UNINSTALL,
            {
              request,
              initiator: call.initiator,
              ...(wire && { admission: wire }),
              ...(agent?.projectOwner && { projectOwner: agent.projectOwner }),
              ...(call.rollbackSnapshotId !== undefined && {
                rollbackSnapshotId: call.rollbackSnapshotId,
              }),
            },
            deadline(),
          );
        },
        (value) => InstalledItemUninstallCommittedSchema.parse(value),
      );
    } catch (error) {
      if (error instanceof InstalledItemUninstallOutage)
        return outageResult(call.request.target, error);
      throw error;
    }
    return settle(committed, admission);
  });
}

export async function finishDeviceMcpRemovalOnDaemon(
  serverId: string,
  recoveryId: string,
  context?: WorkspaceContext,
  repair?: {
    readonly requestedScope?: WorkspaceContext | null;
    validateCurrent(this: void): Promise<void>;
  },
): Promise<InstalledItemMutationResult> {
  await repair?.validateCurrent();
  const admission: MainAdmission | undefined = repair && {
    validateCurrent: repair.validateCurrent,
    scope:
      repair.requestedScope !== undefined
        ? repair.requestedScope
        : (context ?? null),
    strictRevision: false,
    recheck: true,
  };
  return withAdmission(admission, async (wire) => {
    let committed: InstalledItemUninstallCommitted;
    try {
      committed = await onDaemon(
        OP_FINISH,
        (client) =>
          client.instruction(
            OP_FINISH,
            {
              serverId,
              recoveryId,
              ...(context !== undefined && { context }),
              ...(wire && { admission: wire }),
              initiator: 'main',
            },
            deadline(),
          ),
        (value) => InstalledItemUninstallCommittedSchema.parse(value),
      );
    } catch (error) {
      if (error instanceof InstalledItemUninstallOutage)
        return outageResult({ kind: 'mcp-server', serverId }, error);
      throw error;
    }
    return settle(committed, admission);
  });
}
