import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  type CanopyCallerDescriptor,
  WORKER_FILESYSTEM_GRANTS,
  WORKER_GIT_GRANTS,
  WorkerGitRemoteDeviceOriginSchema,
} from '@canopy/protocol/canopy-core';

/**
 * The paired Remote Control writes (CAN-9912): the file revert (Ruling
 * 14:10) and the window text save and file-tree creates. Electron main
 * resolves the IPC call on a paired controller's bridge and sends the
 * instruction naming that device on its own proven peer session. The worker
 * sees every caller as the core, so this guard is where the daemon admits
 * the named device: only a session holding the operation's bridge-origin
 * grant (the launching desktop's proven peer, daemon.ts connectionCaller) may
 * name one, never a session that is itself a bridge, a window or another
 * peer. Everything else is refused before any effect, and nothing falls back
 * in Electron.
 */
interface BridgeOriginFamily {
  readonly operations: ReadonlySet<string>;
  readonly grant: CanopyCallerDescriptor['grants'][number];
  readonly code: NonNullable<CanopyOperationError['payload']['code']>;
  readonly otherOperation: string;
  readonly wrongSession: string;
  readonly malformed: string;
}

const GIT_FAMILY: BridgeOriginFamily = {
  operations: new Set(['worker.git.checkout.file.revert']),
  grant: WORKER_GIT_GRANTS.bridgeOrigin,
  code: 'worker.git.checkoutWrite.callerRefused',
  otherOperation: 'This Git change cannot name a paired device.',
  wrongSession:
    'Only the desktop that owns this computer can revert a file for a paired device.',
  malformed: 'The file revert names an unknown paired device.',
};

const FILESYSTEM_FAMILY: BridgeOriginFamily = {
  operations: new Set([
    'worker.filesystem.file.write',
    'worker.filesystem.directory.create',
  ]),
  grant: WORKER_FILESYSTEM_GRANTS.bridgeOrigin,
  code: 'worker.filesystem.write.callerRefused',
  otherOperation: 'This file change cannot name a paired device.',
  wrongSession:
    'Only the desktop that owns this computer can change files for a paired device.',
  malformed: 'The file change names an unknown paired device.',
};

const REMOTE_SESSION = /^(remote-bridge:|remote-device:)/u;

function originRejected(
  family: BridgeOriginFamily,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: family.code,
    message,
    retry: { kind: 'never' },
  });
}

function originOf(params: unknown): unknown {
  return params !== null && typeof params === 'object'
    ? Reflect.get(params, 'origin')
    : undefined;
}

/** Refuses a paired-device origin this session may not name. */
export function refuseUnadmittedGitBridgeOrigin(
  operation: string,
  params: unknown,
  context: Pick<CanopyHandlerContext, 'caller'>,
): void {
  const origin = originOf(params);
  if (origin === undefined) return;
  const family = operation.startsWith('worker.filesystem.')
    ? FILESYSTEM_FAMILY
    : GIT_FAMILY;
  if (!family.operations.has(operation))
    throw originRejected(family, family.otherOperation);
  const session = context.caller;
  if (
    !session.grants.includes(family.grant) ||
    session.interfaceKind !== 'desktop' ||
    REMOTE_SESSION.test(session.clientInstanceId) ||
    REMOTE_SESSION.test(session.principalId)
  )
    throw originRejected(family, family.wrongSession);
  if (!WorkerGitRemoteDeviceOriginSchema.safeParse(origin).success)
    throw originRejected(family, family.malformed);
}
