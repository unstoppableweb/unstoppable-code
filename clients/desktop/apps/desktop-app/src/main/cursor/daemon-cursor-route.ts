import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_CURSOR_CONNECTION_GRANT,
  type CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
  type CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreCursorConnectionInstructionName,
  type CoreCursorConnectionInstructionParams,
  type CoreCursorConnectionInstructionResult,
  type CoreCursorConnectionQueryName,
  type CoreCursorConnectionQueryParams,
  type CoreCursorConnectionQueryResult,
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
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's Cursor connection route to core-daemon (CAN-9909, RC-10).
 * The daemon is the single writer of `cursorEnabled` and setup admission on
 * macOS, Linux and Windows, over main's proven peer. Nothing falls back to
 * writing `cursorEnabled` in process: an unreachable or latched daemon throws
 * {@link CursorDaemonUnavailableError} with nothing sent, and a call already
 * sent is never replayed.
 */
export const DAEMON_CURSOR_CONNECTION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Upper bound for any daemon Cursor connection RPC or session acquisition. */
export const DAEMON_CURSOR_CALL_TIMEOUT_MS = 15_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonCursorConnection(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_CURSOR_CONNECTION_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** The daemon could not take the call; nothing was sent. */
export class CursorDaemonUnavailableError extends Error {
  constructor() {
    super(
      "The app's background service is unavailable, so Cursor can't be reached right now. Try again in a moment.",
    );
    this.name = 'CursorDaemonUnavailableError';
  }
}

/** The daemon connection dropped or timed out after the call was sent. */
export class CursorDaemonUnconfirmedError extends Error {
  constructor() {
    super(
      "The app's background service stopped before it confirmed this Cursor change. Try again.",
    );
    this.name = 'CursorDaemonUnconfirmedError';
  }
}

/**
 * A refusal the daemon's Cursor connection raised, with its own copy, code
 * and kind. An `unavailable` kind (writes held, service stopping) wrote
 * nothing and may succeed later.
 */
export class CursorDaemonRefusal extends Error {
  constructor(
    message: string,
    public readonly refusalCode: string | undefined,
    public readonly refusalKind?: string,
  ) {
    super(message);
    this.name = 'CursorDaemonRefusal';
  }
}

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('Cursor connection operation unavailable', {
    operation,
    reason,
  });
}

/** Main's daemon session, seen through the Cursor connection definitions only. */
type CursorDaemonClient = Pick<
  CanopyClient<
    typeof CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
    typeof CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
    Record<never, never>
  >,
  'query' | 'instruction' | 'signal' | 'manifest'
>;

/**
 * The one long-lived owner of main's Cursor daemon session. The connection
 * manager reuses a session only for the same owner signal, so every Cursor
 * call shares this one; a call's own deadline or cancel only bounds its own
 * wait and RPC and never closes the session another call is using.
 */
const owner = new AbortController();

/** Settles with `promise`, or rejects with the signal's reason once it aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('The call was aborted.');
}

async function acquireSession(
  operation: string,
  signal: AbortSignal,
): Promise<CursorDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('cursor_connection', true);
  // Every wait before the send is bounded by the call's own signal, so a hung
  // context lookup, root check or attach cannot outlive the call deadline.
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await untilAborted(getElectronDaemonFilesContext(), signal);
  } catch (error) {
    signal.throwIfAborted();
    throw markUnreachable(error, 'host_unavailable');
  }
  if (
    !(await untilAborted(
      isSameDataRoot(context.canonicalDataRoot, getDataDir()),
      signal,
    ))
  ) {
    noteUnavailable(operation, 'another data root spelling');
    throw new CursorDaemonUnavailableError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:cursor-connection',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CURSOR_CONNECTION_GRANT],
  };
  const session: CursorDaemonClient = (
    await untilAborted(
      getElectronDaemonConnections().get(caller, owner.signal),
      signal,
    )
  ).client;
  signal.throwIfAborted();
  if (!session.manifest.has('operations', operation)) {
    noteUnavailable(operation, 'operation not advertised');
    throw new CursorDaemonUnavailableError();
  }
  return session;
}

/**
 * `bypassLatch`: cancelling an already-admitted setup is still attempted even
 * while the daemon health latch is set, so a transient health latch cannot
 * swallow a cancel and leave the daemon's setup reservation stuck.
 */
async function connect(
  operation: string,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  bypassLatch: boolean,
): Promise<CursorDaemonClient> {
  const platform = hostPlatform();
  const selected = bypassLatch
    ? platform !== null && DAEMON_CURSOR_CONNECTION_PLATFORMS[platform] === true
    : selectDaemonCursorConnection();
  if (!selected) {
    noteUnavailable(operation, 'not selected');
    throw new CursorDaemonUnavailableError();
  }
  try {
    return await acquireSession(operation, signal);
  } catch (error) {
    if (callerSignal?.aborted && !timeoutSignal.aborted) {
      throw error;
    }
    if (timeoutSignal.aborted) {
      getElectronDaemonHealth().noteFallback(
        'cursor_connection',
        'connect_timeout',
      );
      noteUnavailable(operation, 'connect_timeout');
      throw new CursorDaemonUnavailableError();
    }
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('cursor_connection', reason);
      noteUnavailable(operation, reason);
      throw new CursorDaemonUnavailableError();
    }
    throw error;
  }
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: CursorDaemonClient, signal: AbortSignal) => Promise<T>,
  options: {
    signal?: AbortSignal;
    bypassLatch?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(
    options.timeoutMs ?? DAEMON_CURSOR_CALL_TIMEOUT_MS,
  );
  const callSignal = options.signal
    ? AbortSignal.any([owner.signal, timeoutSignal, options.signal])
    : AbortSignal.any([owner.signal, timeoutSignal]);
  const session = await connect(
    operation,
    callSignal,
    timeoutSignal,
    options.signal,
    options.bypassLatch === true,
  );
  try {
    return await call(session, callSignal);
  } catch (error) {
    // Caller-initiated abort propagates unchanged rather than pretending the
    // daemon dropped the connection.
    if (options.signal?.aborted && !timeoutSignal.aborted) {
      throw error;
    }
    if (timeoutSignal.aborted) {
      throw new CursorDaemonUnconfirmedError();
    }
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(wrapped) !== null) {
      throw new CursorDaemonUnconfirmedError();
    }
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    ) {
      throw new CursorDaemonRefusal(
        wrapped.payload.message,
        wrapped.payload.code,
        wrapped.payload.kind,
      );
    }
    throw wrapped;
  }
}

export function queryCursorConnectionOnDaemon<
  K extends CoreCursorConnectionQueryName,
>(
  operation: K,
  params: CoreCursorConnectionQueryParams<K>,
  signal?: AbortSignal,
  options?: {
    timeoutMs?: number;
  },
): Promise<CoreCursorConnectionQueryResult<K>> {
  return runOnDaemon(
    operation,
    (session, callSignal) =>
      session.query(operation, params, { signal: callSignal }),
    {
      ...(signal ? { signal } : {}),
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    },
  );
}

export function cancelCursorSetupOnDaemon(
  setupId: string,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<Record<string, never>> {
  return runOnDaemon(
    'core.cursor.connection.cancel',
    (session, callSignal) =>
      session.instruction(
        'core.cursor.connection.cancel',
        { setupId },
        { signal: callSignal },
      ),
    {
      ...options,
      bypassLatch: true,
    },
  );
}

export function instructCursorConnectionOnDaemon<
  K extends CoreCursorConnectionInstructionName,
>(
  operation: K,
  params: CoreCursorConnectionInstructionParams<K>,
  options?: {
    signal?: AbortSignal;
    bypassLatch?: boolean;
    timeoutMs?: number;
  },
): Promise<CoreCursorConnectionInstructionResult<K>> {
  return runOnDaemon(
    operation,
    (session, callSignal) =>
      session.instruction(operation, params, { signal: callSignal }),
    {
      ...options,
      bypassLatch:
        options?.bypassLatch ??
        (operation === 'core.cursor.connection.cancel' ||
          operation === 'core.cursor.connection.accountChange.release'),
    },
  );
}
