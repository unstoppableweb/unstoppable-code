import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_OPENCODE_GRANT,
  type CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
  type CORE_OPENCODE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreOpenCodeInstructionName,
  type CoreOpenCodeInstructionParams,
  type CoreOpenCodeInstructionResult,
  type CoreOpenCodeQueryParams,
  type CoreOpenCodeQueryResult,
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
 * Electron main's managed OpenCode connection on core-daemon (CAN-9909). The
 * daemon is the one writer of `opencodeEnabled` and owns setup admission,
 * enable, disable, status and model discovery on macOS, Linux and Windows, over main's proven
 * peer. Nothing runs in process: an unreachable or latched daemon throws
 * {@link OpenCodeDaemonUnavailableError} with nothing sent, and a call
 * already sent is never replayed.
 */
export const DAEMON_OPENCODE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Bound on a single daemon RPC so main never waits indefinitely. */
const DAEMON_OPENCODE_RPC_TIMEOUT_MS = 30_000;
/** Bound on `models.list`, which spawns and tears down a 60s discovery probe. */
const DAEMON_OPENCODE_MODELS_TIMEOUT_MS = 65_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonOpenCode(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_OPENCODE_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** The daemon could not take the call; nothing was sent. */
export class OpenCodeDaemonUnavailableError extends Error {
  constructor() {
    super(
      "The app's background service is unavailable, so OpenCode can't be set up right now. Try again in a moment.",
    );
    this.name = 'OpenCodeDaemonUnavailableError';
  }
}

/** The daemon connection dropped after the call was sent. */
export class OpenCodeDaemonUnconfirmedError extends Error {
  constructor() {
    super(
      "The app's background service stopped before it confirmed this OpenCode change. Try again.",
    );
    this.name = 'OpenCodeDaemonUnconfirmedError';
  }
}

/** A refusal the daemon's OpenCode service raised, with its own copy and code. */
export class OpenCodeDaemonRefusal extends Error {
  constructor(
    message: string,
    public readonly refusalCode: string | undefined,
  ) {
    super(message);
    this.name = 'OpenCodeDaemonRefusal';
  }
}

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('OpenCode operation unavailable', { operation, reason });
}

/** Main's daemon session, seen through the OpenCode definitions only. */
type OpenCodeDaemonClient = Pick<
  CanopyClient<
    typeof CORE_OPENCODE_QUERY_DEFINITIONS,
    typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
    Record<string, never>
  >,
  'query' | 'instruction' | 'signal' | 'manifest'
>;

const owner = new AbortController();

function boundedSignal(
  signal?: AbortSignal,
  timeoutMs = DAEMON_OPENCODE_RPC_TIMEOUT_MS,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function acquireSession(
  operation: string,
): Promise<OpenCodeDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('opencode', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable(operation, 'another data root spelling');
    throw new OpenCodeDaemonUnavailableError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:opencode',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_OPENCODE_GRANT],
  };
  const session: OpenCodeDaemonClient = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) {
    noteUnavailable(operation, 'operation not advertised');
    throw new OpenCodeDaemonUnavailableError();
  }
  return session;
}

async function connect(operation: string): Promise<OpenCodeDaemonClient> {
  if (!selectDaemonOpenCode()) {
    noteUnavailable(operation, 'not selected');
    throw new OpenCodeDaemonUnavailableError();
  }
  try {
    return await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('opencode', reason);
      noteUnavailable(operation, reason);
      throw new OpenCodeDaemonUnavailableError();
    }
    throw error;
  }
}

function mapSentError(session: OpenCodeDaemonClient, error: unknown): unknown {
  const wrapped =
    session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  if (daemonUnreachableReason(wrapped) !== null)
    return new OpenCodeDaemonUnconfirmedError();
  if (
    wrapped instanceof CanopyClientError ||
    wrapped instanceof CanopyOperationError
  )
    return new OpenCodeDaemonRefusal(
      wrapped.payload.message,
      wrapped.payload.code,
    );
  return wrapped;
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: OpenCodeDaemonClient) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const session = await connect(operation);
  try {
    return await call(session);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw mapSentError(session, error);
  }
}

export function readOpenCodeStatusOnDaemon(
  signal?: AbortSignal,
): Promise<CoreOpenCodeQueryResult<'core.opencode.connection.status.get'>> {
  return runOnDaemon(
    'core.opencode.connection.status.get',
    (session) =>
      session.query(
        'core.opencode.connection.status.get',
        {},
        { signal: boundedSignal(signal) },
      ),
    signal,
  );
}

export function listOpenCodeModelsOnDaemon(
  params: CoreOpenCodeQueryParams<'core.opencode.connection.models.list'> = {},
  signal?: AbortSignal,
): Promise<CoreOpenCodeQueryResult<'core.opencode.connection.models.list'>> {
  return runOnDaemon(
    'core.opencode.connection.models.list',
    (session) =>
      session.query('core.opencode.connection.models.list', params, {
        signal: boundedSignal(signal, DAEMON_OPENCODE_MODELS_TIMEOUT_MS),
      }),
    signal,
  );
}

export function instructOpenCodeOnDaemon<K extends CoreOpenCodeInstructionName>(
  operation: K,
  params: CoreOpenCodeInstructionParams<K>,
  signal?: AbortSignal,
): Promise<CoreOpenCodeInstructionResult<K>> {
  return runOnDaemon(
    operation,
    (session) =>
      session.instruction(operation, params, { signal: boundedSignal(signal) }),
    signal,
  );
}

/**
 * Admits and reserves a setup on the daemon (which saves
 * `opencodeEnabled: false`). Aborting `signal` sends
 * `core.opencode.connection.cancel` for this id and rethrows the caller's
 * abort reason.
 */
export async function connectOpenCodeOnDaemon(
  operationId: string,
  signal: AbortSignal,
): Promise<CoreOpenCodeInstructionResult<'core.opencode.connection.connect'>> {
  const session = await connect('core.opencode.connection.connect');
  const cancel = (): void => {
    void session
      .instruction(
        'core.opencode.connection.cancel',
        { operationId },
        { signal: AbortSignal.timeout(10_000) },
      )
      .catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    return await session.instruction(
      'core.opencode.connection.connect',
      { operationId },
      { signal: boundedSignal(signal) },
    );
  } catch (error) {
    // The caller's Stop or bound ended it: rethrow that abort, not the
    // daemon's cancelled refusal.
    if (signal.aborted) throw signal.reason;
    throw mapSentError(session, error);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
