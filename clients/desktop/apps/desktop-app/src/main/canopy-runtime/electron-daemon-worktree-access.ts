import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_SIDEBAR_GROUP_READ_GRANT,
  CORE_SUMMARY_GRANTS,
  CORE_WORK_ENTRY_READ_GRANT,
  CORE_WORKTREE_BASE_BRANCH_GRANTS,
  CORE_WORKTREE_REPO_ENTRIES_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { isReadLeaseLost } from './daemon-read-lease';
import type { ElectronDaemonClient } from './electron-daemon-host';

const DAEMON_CURSOR_LIMIT = 256;
const DAEMON_CALLER_SESSION_LIMIT = 16;
const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

const owner = new AbortController();
const daemonCursors = new Set<string>();
const callerOwners = new Map<string, AbortController>();
const evictedSignals = new WeakSet<AbortSignal>();

function daemonClientInstanceId(
  caller: CanopyCallerDescriptor | undefined,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): string {
  const key = JSON.stringify([
    caller
      ? [
          caller.principalId,
          caller.authorityId,
          caller.interfaceKind,
          caller.clientInstanceId,
        ]
      : null,
    [...grants].sort(),
  ]);
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `electron-main:worktree-reads:${digest}`;
}

function cursorKey(
  caller: CanopyCallerDescriptor | undefined,
  cursor: string,
): string {
  return `${daemonClientInstanceId(caller, ['core.worktree.read'])}:${cursor}`;
}

export function rememberCursor(
  caller: CanopyCallerDescriptor | undefined,
  cursor: string | null | undefined,
): void {
  if (!cursor) return;
  const key = cursorKey(caller, cursor);
  daemonCursors.delete(key);
  daemonCursors.add(key);
  if (daemonCursors.size <= DAEMON_CURSOR_LIMIT) return;
  const oldest = daemonCursors.values().next().value;
  if (oldest !== undefined) daemonCursors.delete(oldest);
}

export function isDaemonCursorKnown(
  caller: CanopyCallerDescriptor | undefined,
  cursor: string,
): boolean {
  return daemonCursors.has(cursorKey(caller, cursor));
}

function sessionOwner(clientInstanceId: string): AbortSignal {
  const existing = callerOwners.get(clientInstanceId);
  callerOwners.delete(clientInstanceId);
  const controller = existing ?? new AbortController();
  callerOwners.set(clientInstanceId, controller);
  if (callerOwners.size > DAEMON_CALLER_SESSION_LIMIT) {
    const oldest = callerOwners.entries().next().value;
    if (oldest) {
      callerOwners.delete(oldest[0]);
      evictedSignals.add(oldest[1].signal);
      oldest[1].abort();
    }
  }
  return controller.signal;
}

type DaemonSend<Result> = (
  session: ElectronDaemonClient,
  daemonAuthorityId: string,
) => Promise<Result>;

async function queryOnCallerSession<Result>(
  readCaller: CanopyCallerDescriptor | undefined,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
  operation: string,
  send: DaemonSend<Result>,
): Promise<Result | null> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const clientInstanceId = daemonClientInstanceId(readCaller, grants);
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const ownerSignal = sessionOwner(clientInstanceId);
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, ownerSignal))
      .client;
  } catch (error) {
    if (evictedSignals.has(ownerSignal)) throw daemonWorktreeReadUnavailable();
    throw ownerSignal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
  if (!session.manifest.has('operations', operation)) return null;
  try {
    return await send(session, authorityId);
  } catch (error) {
    if (evictedSignals.has(ownerSignal)) throw daemonWorktreeReadUnavailable();
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/**
 * Shared main-process read session for Electron-main-originated IPC reads.
 * Kept on a single fixed `clientInstanceId` owned by `owner.signal` for the lifetime of the app.
 */
async function queryOnSharedSession<Result>(
  operation: string,
  send: DaemonSend<Result>,
): Promise<Result | null> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      'core.worktree.read',
      CORE_SUMMARY_GRANTS.read,
      CORE_WORKTREE_BASE_BRANCH_GRANTS.read,
      CORE_WORKTREE_REPO_ENTRIES_GRANTS.read,
      CORE_WORK_ENTRY_READ_GRANT,
      CORE_SIDEBAR_GROUP_READ_GRANT,
    ],
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
  if (!session.manifest.has('operations', operation)) return null;
  try {
    return await send(session, authorityId);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

export function errorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

/**
 * A lapsed lease: the code-free `not_found` lease-required refusal, so nothing
 * was sent. Writes rely on that; a read uses `isReadLeaseLost`.
 */
export function isLeaseRefusal(error: unknown): boolean {
  const payload = errorPayload(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

function isCapabilityUnavailable(error: unknown): boolean {
  return errorPayload(error)?.kind === 'capability_unavailable';
}

/** A client refusal rethrown as the operation's own error. */
export function asOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

export function expiredCursor(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This list cursor has expired. Restart the listing without a cursor.',
    retry: { kind: 'never' },
  });
}

async function runOnDaemon<Result>(
  run: () => Promise<Result | null>,
): Promise<Result | null> {
  try {
    return await run();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_reads', reason);
      return null;
    }
    if (isReadLeaseLost(error) || isCapabilityUnavailable(error)) return null;
    throw asOperationError(error);
  }
}

export async function onDaemonShared<Result>(
  operation: string,
  send: DaemonSend<Result>,
): Promise<Result | null> {
  return runOnDaemon(() => queryOnSharedSession(operation, send));
}

/** The daemon cannot answer right now; nothing is read in process. */
export function daemonWorktreeReadUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

/**
 * Runs a read that fails closed (CAN-9913 PR 7.9n, 7.11o): a latched or
 * unreachable daemon (host setup included), a session that closes (or, for a
 * caller session, is evicted) under the read, or a lapsed lease is refused as
 * unavailable with nothing read in process. `null` still means "read in
 * process" for a daemon that does not advertise the operation or answers
 * `capability_unavailable`, and on the shared session `permission_denied` too
 * (an older daemon, or an attached, non-proven peer). Any other refusal
 * propagates as a `CanopyOperationError`.
 */
async function failClosed<Result>(
  run: () => Promise<Result | null>,
  permissionDeniedInProcess: boolean,
): Promise<Result | null> {
  if (getElectronDaemonHealth().isLatched()) {
    throw daemonWorktreeReadUnavailable();
  }
  try {
    return await run();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_reads', reason);
      throw daemonWorktreeReadUnavailable();
    }
    if (isReadLeaseLost(error)) throw daemonWorktreeReadUnavailable();
    const kind = errorPayload(error)?.kind;
    if (
      kind === 'capability_unavailable' ||
      (permissionDeniedInProcess && kind === 'permission_denied')
    ) {
      return null;
    }
    throw asOperationError(error);
  }
}

/** Like {@link onDaemonShared}, but fail closed; see {@link failClosed}. */
export async function onDaemonSharedFailClosed<Result>(
  operation: string,
  send: DaemonSend<Result>,
): Promise<Result | null> {
  return failClosed(() => queryOnSharedSession(operation, send), true);
}

/**
 * A read from this computer's own windows on that caller's own daemon
 * session, failing closed; see {@link failClosed}.
 */
export async function onDaemonCallerFailClosed<Result>(
  caller: CanopyCallerDescriptor | undefined,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
  operation: string,
  send: DaemonSend<Result>,
): Promise<Result | null> {
  return failClosed(
    () => queryOnCallerSession(caller, grants, operation, send),
    false,
  );
}

/** Tests only: forget every daemon-issued cursor and per-caller session. */
export function resetDaemonWorktreeSession(): void {
  daemonCursors.clear();
  for (const controller of callerOwners.values()) controller.abort();
  callerOwners.clear();
}
