import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS,
  CoreWorkspacePersonalUpgradeConvertResultSchema,
  CoreWorkspacePersonalUpgradeHostRequestSchema,
  CoreWorkspacePersonalUpgradeHostRespondResultSchema,
  CoreWorkspacePersonalUpgradeStatusResultSchema,
  type CanopyCallerDescriptor,
  type CoreWorkspacePersonalUpgradeConvertResult,
  type CoreWorkspacePersonalUpgradeHostReply,
  type CoreWorkspacePersonalUpgradeHostRequest,
  type CoreWorkspacePersonalUpgradeHostRespondResult,
  type CoreWorkspacePersonalUpgradeStatusResult,
} from '@canopy/protocol/canopy-core';
import type { PersonalProjectConversionRequest } from '@canopy/protocol/organizations';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  createPersonalUpgradeHostResponder,
  type PersonalUpgradeHostResponder,
} from '../services/personal-upgrade-host-responder';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_PERSONAL_UPGRADE_CONVERSION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const PERSONAL_UPGRADE_STATUS_DEADLINE_MS = 10_000;
export const PERSONAL_UPGRADE_CONVERT_DEADLINE_MS = 15 * 60_000;
const PERSONAL_UPGRADE_HOST_REPLY_DEADLINE_MS = 30_000;

const OP_STATUS = 'core.workspace.personalUpgrade.status' as const;
const OP_CONVERT = 'core.workspace.personalUpgrade.convert' as const;
const OP_HOST_REQUESTS = 'core.workspace.personalUpgrade.hostRequests' as const;
const OP_HOST_RESPOND = 'core.workspace.personalUpgrade.hostRespond' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPersonalUpgradeConversion(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PERSONAL_UPGRADE_CONVERSION_PLATFORMS[platform] === true &&
    evaluateStorageWrite('personal_organization_upgrade', 'daemon', ownership)
      .allowed
  );
}

export function unavailablePersonalUpgradeError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function invalidPersonalUpgradeResponseError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message:
      "The app's background service returned an unexpected personal-upgrade response.",
    retry: { kind: 'never' },
  });
}

type ConversionConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type ConversionClient = ConversionConnection['client'];
const owner = new AbortController();

interface ActiveHostBridge {
  readonly session: ConversionConnection;
  readonly responder: PersonalUpgradeHostResponder;
  readonly close: () => void;
}

let activeHostBridge: ActiveHostBridge | undefined;
let openingHostBridge: Promise<void> | undefined;
let hostBridgeWatcherStarted = false;

function detachHostBridge(): void {
  const current = activeHostBridge;
  activeHostBridge = undefined;
  if (current) {
    current.responder.stop();
    current.close();
  }
}

export function resetDaemonPersonalUpgradeHostBridgeForTests(): void {
  detachHostBridge();
  openingHostBridge = undefined;
  hostBridgeWatcherStarted = false;
}

async function acquirePersonalUpgradeConversionSession(): Promise<ConversionConnection> {
  getElectronDaemonHealth().setConsumerEnabled(
    'personal_upgrade_conversion',
    true,
  );
  let authorityId: string;
  let canonicalDataRoot: string;
  try {
    ({ authorityId, canonicalDataRoot } =
      await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir()))) {
    throw unavailablePersonalUpgradeError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:personal-upgrade-conversion',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

async function ensureHostBridge(
  connection: ConversionConnection,
): Promise<void> {
  const client = connection.client;
  if (
    !client.manifest.has('streams', OP_HOST_REQUESTS) ||
    !client.manifest.has('operations', OP_HOST_RESPOND)
  ) {
    return;
  }
  if (
    activeHostBridge &&
    activeHostBridge.session === connection &&
    !connection.signal.aborted &&
    !client.signal.aborted
  ) {
    return;
  }
  if (openingHostBridge) {
    await openingHostBridge;
    if (
      activeHostBridge &&
      activeHostBridge.session === connection &&
      !connection.signal.aborted &&
      !client.signal.aborted
    ) {
      return;
    }
  }
  const open = (async (): Promise<void> => {
    detachHostBridge();
    const responder = createPersonalUpgradeHostResponder();
    const handle = await client.openStream(OP_HOST_REQUESTS, {
      cursor: null,
    });
    if (connection.signal.aborted || client.signal.aborted) {
      responder.stop();
      handle.close();
      throw unavailablePersonalUpgradeError();
    }
    const onAbort = (): void => {
      if (activeHostBridge?.session === connection) detachHostBridge();
    };
    connection.signal.addEventListener('abort', onAbort, { once: true });
    client.signal.addEventListener('abort', onAbort, { once: true });

    let attached = false;
    let endedWhileAttaching = false;
    const held: CoreWorkspacePersonalUpgradeHostRequest[] = [];

    const serve = (request: CoreWorkspacePersonalUpgradeHostRequest): void => {
      void responder.handle(
        request,
        async (
          reply: CoreWorkspacePersonalUpgradeHostReply,
        ): Promise<CoreWorkspacePersonalUpgradeHostRespondResult> => {
          if (connection.signal.aborted || client.signal.aborted) {
            return { ok: false, errorCode: 'not-found' };
          }
          const raw: unknown = await client.instruction(
            OP_HOST_RESPOND,
            { reply },
            {
              metadata: {
                deadlineAt: new Date(
                  Date.now() + PERSONAL_UPGRADE_HOST_REPLY_DEADLINE_MS,
                ).toISOString(),
              },
            },
          );
          const parsed =
            CoreWorkspacePersonalUpgradeHostRespondResultSchema.safeParse(raw);
          return parsed.success
            ? parsed.data
            : { ok: false, errorCode: 'not-found' };
        },
      );
    };

    handle.onFrame((frame) => {
      if (frame.kind === 'item') {
        const parsed = CoreWorkspacePersonalUpgradeHostRequestSchema.safeParse(
          frame.item,
        );
        if (!parsed.success) return;
        if (attached) serve(parsed.data);
        else held.push(parsed.data);
      } else {
        if (attached) {
          if (activeHostBridge?.session === connection) detachHostBridge();
        } else {
          endedWhileAttaching = true;
        }
      }
    });

    if (
      endedWhileAttaching ||
      connection.signal.aborted ||
      client.signal.aborted
    ) {
      connection.signal.removeEventListener('abort', onAbort);
      client.signal.removeEventListener('abort', onAbort);
      responder.stop();
      handle.close();
      return;
    }

    activeHostBridge = {
      session: connection,
      responder,
      close: (): void => {
        connection.signal.removeEventListener('abort', onAbort);
        client.signal.removeEventListener('abort', onAbort);
        handle.close();
      },
    };
    attached = true;
    for (const item of held) serve(item);
  })();
  openingHostBridge = open;
  try {
    await open;
  } finally {
    if (openingHostBridge === open) openingHostBridge = undefined;
  }
}

export function startPersonalUpgradeHostBridge(): void {
  const attach = (): void => {
    if (!selectDaemonPersonalUpgradeConversion()) return;
    if (getElectronDaemonHealth().isLatched()) return;
    void acquirePersonalUpgradeConversionSession()
      .then((connection) => {
        if (isAdmittedAnotherBuildDaemon(connection.client.identity)) return;
        return ensureHostBridge(connection);
      })
      .catch((): void => undefined);
  };
  if (!hostBridgeWatcherStarted) {
    hostBridgeWatcherStarted = true;
    onElectronDaemonLeaseActive(() => {
      attach();
    });
  }
  attach();
}

function isLapsedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

async function runPersonalUpgradeOnDaemon<Result>(
  operation: typeof OP_STATUS | typeof OP_CONVERT,
  run: (
    client: ConversionClient,
    connection: ConversionConnection,
  ) => Promise<Result>,
): Promise<Result | null> {
  if (getElectronDaemonHealth().isLatched()) {
    throw unavailablePersonalUpgradeError();
  }
  try {
    const connection = await acquirePersonalUpgradeConversionSession();
    const session = connection.client;
    if (isAdmittedAnotherBuildDaemon(session.identity)) {
      throw unavailablePersonalUpgradeError();
    }
    if (!session.manifest.has('operations', operation)) return null;
    try {
      return await run(session, connection);
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback(
        'personal_upgrade_conversion',
        reason,
      );
      throw unavailablePersonalUpgradeError();
    }
    if (isLapsedLease(error)) throw unavailablePersonalUpgradeError();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function getPersonalUpgradeStatusOnDaemon(params: {
  readonly operationId: string;
  readonly acknowledgeTerminal?: true;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<CoreWorkspacePersonalUpgradeStatusResult | null> {
  if (!selectDaemonPersonalUpgradeConversion(params.ownership)) return null;
  const result = await runPersonalUpgradeOnDaemon(OP_STATUS, (client) =>
    client.instruction(
      OP_STATUS,
      {
        operationId: params.operationId,
        ...(params.acknowledgeTerminal !== undefined
          ? { acknowledgeTerminal: params.acknowledgeTerminal }
          : {}),
      },
      {
        metadata: {
          deadlineAt: new Date(
            Date.now() + PERSONAL_UPGRADE_STATUS_DEADLINE_MS,
          ).toISOString(),
        },
      },
    ),
  );
  if (result === null) return null;
  const parsed =
    CoreWorkspacePersonalUpgradeStatusResultSchema.safeParse(result);
  if (!parsed.success) throw invalidPersonalUpgradeResponseError();
  return parsed.data;
}

export async function convertPersonalProjectsOnDaemon(params: {
  readonly request: PersonalProjectConversionRequest;
  readonly assertCanRemove?: () => void;
  readonly retry?: boolean;
  readonly background?: boolean;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<CoreWorkspacePersonalUpgradeConvertResult | null> {
  if (!selectDaemonPersonalUpgradeConversion(params.ownership)) return null;
  const result = await runPersonalUpgradeOnDaemon(
    OP_CONVERT,
    async (client, connection) => {
      await ensureHostBridge(connection);
      params.assertCanRemove?.();
      return client.instruction(
        OP_CONVERT,
        {
          operationId: params.request.operationId,
          organizationId: params.request.organizationId,
          workspaceIds: [...params.request.workspaceIds],
          ...(params.request.workspaceId !== undefined
            ? { workspaceId: params.request.workspaceId }
            : {}),
          ...(params.request.submissionId !== undefined
            ? { submissionId: params.request.submissionId }
            : {}),
          ...(params.request.retryWorkspaceIds !== undefined
            ? { retryWorkspaceIds: [...params.request.retryWorkspaceIds] }
            : {}),
          ...(params.retry !== undefined ? { retry: params.retry } : {}),
          ...(params.background !== undefined
            ? { background: params.background }
            : {}),
        },
        {
          metadata: {
            deadlineAt: new Date(
              Date.now() + PERSONAL_UPGRADE_CONVERT_DEADLINE_MS,
            ).toISOString(),
          },
        },
      );
    },
  );
  if (result === null) return null;
  const parsed =
    CoreWorkspacePersonalUpgradeConvertResultSchema.safeParse(result);
  if (!parsed.success) throw invalidPersonalUpgradeResponseError();
  return parsed.data;
}
