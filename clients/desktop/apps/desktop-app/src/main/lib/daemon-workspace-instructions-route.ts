import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { createWorkspaceItemStoreLocks } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import type { CoreWorkspaceInstructionsHandlers } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { CANOPY_MAX_MESSAGE_BYTES } from '@canopy/core-transport';
import {
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceInstructionsGetResult,
  type CoreWorkspaceInstructionsUpdateParams,
  type CoreWorkspaceInstructionsUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { hostPlatform, payloadOf } from './daemon-workspace-metadata-route';
import {
  isDaemonRoutableCaller,
  isDaemonRoutableWindowCaller,
} from '../canopy-runtime/daemon-routable-caller';

const INSTRUCTIONS_UPDATE = 'core.workspace.instructions.update';
const COULD_NOT_SAVE = "Couldn't save workspace instructions because";

export const DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_WORKSPACE_INSTRUCTIONS_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function selectsHost(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  const platform = hostPlatform();
  return platform !== null && platforms[platform];
}

const owner = new AbortController();

type InstructionsSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

async function openSession(
  consumer: 'workspace_instruction_reads' | 'workspace_instruction_writes',
  clientInstanceId:
    | 'electron-main:workspace-instruction-reads'
    | 'electron-main:workspace-instruction-writes',
  grant: CanopyCallerDescriptor['grants'][number],
): Promise<InstructionsSession> {
  getElectronDaemonHealth().setConsumerEnabled(consumer, true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId,
        authorityId,
        interfaceKind: 'desktop',
        grants: [grant],
      },
      owner.signal,
    )
  ).client;
}

async function readWorkspaceInstructionsInDaemon(
  workspaceId: string,
): Promise<CoreWorkspaceInstructionsGetResult> {
  const health = getElectronDaemonHealth();
  if (health.isLatched()) throw daemonWorktreeReadUnavailable();
  let session: InstructionsSession | undefined;
  try {
    session = await openSession(
      'workspace_instruction_reads',
      'electron-main:workspace-instruction-reads',
      CORE_WORKSPACE_INSTRUCTIONS_GRANTS.read,
    );
    return await session.query('core.workspace.instructions.get', {
      workspaceId,
    });
  } catch (error) {
    const reason = daemonUnreachableReason(
      session?.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error,
    );
    if (reason !== null)
      health.noteFallback('workspace_instruction_reads', reason);
    if (reason !== null || payloadOf(error)?.kind === 'not_found')
      throw daemonWorktreeReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function withDaemonWorkspaceInstructionsRead(
  handlers: CoreWorkspaceInstructionsHandlers,
): CoreWorkspaceInstructionsHandlers {
  const inProcess = handlers.queries['core.workspace.instructions.get'];
  return {
    ...handlers,
    queries: {
      'core.workspace.instructions.get': (params, context) =>
        isDaemonRoutableCaller(context?.caller) &&
        selectsHost(DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS)
          ? readWorkspaceInstructionsInDaemon(params.workspaceId)
          : inProcess(params, context),
    },
  };
}

const UNKNOWN_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'cancelled',
  'deadline_exceeded',
  'unavailable',
]);

function mayNotHaveSaved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: `${COULD_NOT_SAVE} the background service isn't reachable. Try again to finish this change.`,
    retry: { kind: 'same_request' },
  });
}

function notServed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: `${COULD_NOT_SAVE} the background service is from another version. Restart the app and try again.`,
    details: { operation: INSTRUCTIONS_UPDATE },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

function saveFailed(error: CanopyClientError): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: `${COULD_NOT_SAVE} of a filesystem error. Try again to finish this change.`,
      retry: { kind: 'same_request' },
    },
    error,
  );
}

async function updateWorkspaceInstructionsInDaemon(
  params: CoreWorkspaceInstructionsUpdateParams,
  onSend: () => void,
): Promise<CoreWorkspaceInstructionsUpdateResult> {
  const health = getElectronDaemonHealth();
  if (health.isLatched()) throw mayNotHaveSaved();
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({
      jsonrpc: '2.0',
      id: Number.MAX_SAFE_INTEGER,
      method: INSTRUCTIONS_UPDATE,
      params,
    }),
    'utf8',
  );
  if (envelopeBytes > CANOPY_MAX_MESSAGE_BYTES)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `${COULD_NOT_SAVE} they're too large. Shorten them and try again.`,
      retry: { kind: 'never' },
    });
  let session: InstructionsSession;
  try {
    session = await openSession(
      'workspace_instruction_writes',
      'electron-main:workspace-instruction-writes',
      CORE_WORKSPACE_INSTRUCTIONS_GRANTS.write,
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      health.noteFallback('workspace_instruction_writes', reason);
      throw mayNotHaveSaved();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (!session.manifest.has('operations', INSTRUCTIONS_UPDATE))
    throw notServed();
  onSend();
  try {
    return await session.instruction(INSTRUCTIONS_UPDATE, params, {
      signal: session.signal,
    });
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (
      daemonUnreachableReason(wrapped) !== null ||
      !(wrapped instanceof CanopyClientError) ||
      UNKNOWN_OUTCOME_KINDS.has(wrapped.payload.kind)
    )
      throw mayNotHaveSaved();
    if (wrapped.payload.kind === 'internal') throw saveFailed(wrapped);
    if (
      !wrapped.payload.code &&
      (wrapped.payload.kind === 'not_found' ||
        wrapped.payload.kind === 'failed_precondition')
    )
      throw mayNotHaveSaved();
    throw new CanopyOperationError(wrapped.payload, wrapped);
  }
}

const IN_LOCK_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'core.workspace.instructions.workspaceNotFound',
  'core.workspace.instructions.preconditionFailed',
  'core.workspace.instructions.unsupportedLayout',
]);

function assertNoUncertainSave(
  workspaceId: string,
  pendingUncertain: ReadonlySet<string>,
): void {
  if (pendingUncertain.has(workspaceId)) throw mayNotHaveSaved();
}

export function withDaemonWorkspaceInstructions(
  handlers: CoreWorkspaceInstructionsHandlers,
  recordRoutedUpdate: (
    workspaceId: string,
    caller: CanopyCallerDescriptor,
  ) => void,
): CoreWorkspaceInstructionsHandlers {
  const inProcess = handlers.instructions['core.workspace.instructions.update'];
  const withUpdateLock = createWorkspaceItemStoreLocks();
  const pendingUncertain = new Set<string>();
  return {
    ...withDaemonWorkspaceInstructionsRead(handlers),
    instructions: {
      'core.workspace.instructions.update': (params, context) =>
        withUpdateLock(params.workspaceId, async () => {
          if (
            !isDaemonRoutableWindowCaller(context?.caller) ||
            !selectsHost(DAEMON_WORKSPACE_INSTRUCTIONS_WRITE_PLATFORMS)
          ) {
            assertNoUncertainSave(params.workspaceId, pendingUncertain);
            return inProcess(params, context);
          }
          let sent = false;
          try {
            const result = await updateWorkspaceInstructionsInDaemon(
              params,
              () => {
                sent = true;
              },
            );
            pendingUncertain.delete(params.workspaceId);
            recordRoutedUpdate(params.workspaceId, context.caller);
            return result;
          } catch (error) {
            if (sent && error instanceof CanopyOperationError) {
              if (
                error.payload.kind === 'unavailable' &&
                error.payload.retry.kind === 'same_request'
              )
                pendingUncertain.add(params.workspaceId);
              else if (
                error.payload.code !== undefined &&
                IN_LOCK_REFUSAL_CODES.has(error.payload.code)
              )
                pendingUncertain.delete(params.workspaceId);
            }
            throw error;
          }
        }),
    },
  };
}
