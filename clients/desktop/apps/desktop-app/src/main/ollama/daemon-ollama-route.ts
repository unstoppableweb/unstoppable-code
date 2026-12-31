import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_OLLAMA_GRANT,
  type CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
  type CORE_OLLAMA_QUERY_DEFINITIONS,
  type CORE_OLLAMA_STREAM_DEFINITIONS,
  CanopyHostExecutionSchema,
  CoreOllamaDiscoverySchema,
  type CanopyCallerDescriptor,
  type CanopyHostExecution,
  type CoreOllamaDiscovery,
  type CoreOllamaEventsItem,
  type CoreOllamaInstructionName,
  type CoreOllamaInstructionParams,
  type CoreOllamaInstructionResult,
  type CoreOllamaQueryName,
  type CoreOllamaQueryParams,
  type CoreOllamaQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { getEnhancedEnv, getLoginShellPath } from '../pipelines/config-paths';

export const DAEMON_OLLAMA_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonOllama(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_OLLAMA_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

export class OllamaDaemonUnavailableError extends Error {
  constructor() {
    super(
      "The app's background service is unavailable, so Ollama can't be reached right now. Try again in a moment.",
    );
    this.name = 'OllamaDaemonUnavailableError';
  }
}

export class OllamaDaemonUnconfirmedError extends Error {
  constructor() {
    super(
      "The app's background service stopped before it confirmed this Ollama change. Try again.",
    );
    this.name = 'OllamaDaemonUnconfirmedError';
  }
}

export class OllamaDaemonRefusal extends Error {
  constructor(
    message: string,
    public readonly refusalCode: string | undefined,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'OllamaDaemonRefusal';
  }
}

export const OLLAMA_QUITTING_CODE = 'core.ollama.quitting';

const START_CAPABLE: ReadonlySet<string> = new Set([
  'core.ollama.models.refresh',
  'core.ollama.model.install',
  'core.ollama.model.remove',
  'core.ollama.server.prepare',
]);

let ollamaQuitting = false;

export function markOllamaQuitting(): void {
  ollamaQuitting = true;
}

export function assertOllamaStartAllowed(operation: string): void {
  if (ollamaQuitting && START_CAPABLE.has(operation))
    throw new OllamaDaemonRefusal(
      'Ollama is shutting down with the app.',
      OLLAMA_QUITTING_CODE,
    );
}

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('Ollama operation unavailable', { operation, reason });
}

function ollamaExecution(): CanopyHostExecution | undefined {
  const childEnvironment: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    getEnhancedEnv({ environment: { runtime: 'canopy' } }),
  )) {
    if (typeof value !== 'string') continue;
    if (key === '' || key.includes('=') || key.includes('\0')) continue;
    if (value.includes('\0')) continue;
    childEnvironment[key] = value;
  }
  const parsed = CanopyHostExecutionSchema.safeParse({ childEnvironment });
  return parsed.success ? parsed.data : undefined;
}

function ollamaDiscovery(): CoreOllamaDiscovery | undefined {
  const named = (value: string | undefined): string | null =>
    value !== undefined && value.trim().length > 0 ? value : null;
  const parsed = CoreOllamaDiscoverySchema.safeParse({
    searchPath: getLoginShellPath(),
    executable: named(process.env.OLLAMA_EXECUTABLE),
    binaryPath: named(getBrandEnv(process.env, 'OLLAMA_BINARY_PATH')),
  });
  return parsed.success ? parsed.data : undefined;
}

type OllamaDaemonClient = Pick<
  CanopyClient<
    typeof CORE_OLLAMA_QUERY_DEFINITIONS,
    typeof CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
    typeof CORE_OLLAMA_STREAM_DEFINITIONS
  >,
  'query' | 'instruction' | 'openStream' | 'signal' | 'manifest'
>;

const owner = new AbortController();
const EVENTS = 'core.ollama.events' as const;

async function acquireSession(operation: string): Promise<OllamaDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('ollama', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable(operation, 'another data root spelling');
    throw new OllamaDaemonUnavailableError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:ollama',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_OLLAMA_GRANT],
  };
  const session: OllamaDaemonClient = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  const kind = operation === EVENTS ? 'streams' : 'operations';
  if (!session.manifest.has(kind, operation)) {
    noteUnavailable(operation, 'operation not advertised');
    throw new OllamaDaemonUnavailableError();
  }
  return session;
}

async function connect(
  operation: string,
  quitting = false,
): Promise<OllamaDaemonClient> {
  const platform = hostPlatform();
  const selected = quitting
    ? platform !== null && DAEMON_OLLAMA_PLATFORMS[platform] === true
    : selectDaemonOllama();
  if (!selected) {
    noteUnavailable(operation, 'not selected');
    throw new OllamaDaemonUnavailableError();
  }
  try {
    return await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('ollama', reason);
      noteUnavailable(operation, reason);
      throw new OllamaDaemonUnavailableError();
    }
    throw error;
  }
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: OllamaDaemonClient) => Promise<T>,
  quitting = false,
): Promise<T> {
  assertOllamaStartAllowed(operation);
  const session = await connect(operation, quitting);
  assertOllamaStartAllowed(operation);
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(wrapped) !== null)
      throw new OllamaDaemonUnconfirmedError();
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    )
      throw new OllamaDaemonRefusal(
        wrapped.payload.message,
        wrapped.payload.code,
        wrapped.payload.details,
      );
    throw wrapped;
  }
}

const WITH_EXECUTION: ReadonlySet<string> = new Set([
  'core.ollama.state.get',
  'core.ollama.models.refresh',
  'core.ollama.model.install',
  'core.ollama.model.remove',
  'core.ollama.configuration.set',
  'core.ollama.executablePath.set',
  'core.ollama.installation.detect',
  'core.ollama.install',
  'core.ollama.server.prepare',
  'core.ollama.environment.refresh',
]);

function executionOption(operation: string): {
  execution?: CanopyHostExecution;
} {
  if (!WITH_EXECUTION.has(operation)) return {};
  const execution = ollamaExecution();
  return execution ? { execution } : {};
}

function withDiscovery<P extends object>(operation: string, params: P): P {
  if (!WITH_EXECUTION.has(operation)) return params;
  const discovery = ollamaDiscovery();
  return discovery ? { ...params, discovery } : params;
}

export function queryOllamaOnDaemon<K extends CoreOllamaQueryName>(
  operation: K,
  params: CoreOllamaQueryParams<K>,
): Promise<CoreOllamaQueryResult<K>> {
  return runOnDaemon(operation, (session) =>
    session.query(
      operation,
      withDiscovery(operation, params),
      executionOption(operation),
    ),
  );
}

export function instructOllamaOnDaemon<K extends CoreOllamaInstructionName>(
  operation: K,
  params: CoreOllamaInstructionParams<K>,
  assertCanSend?: () => void,
): Promise<CoreOllamaInstructionResult<K>> {
  return runOnDaemon(
    operation,
    (session) => {
      assertCanSend?.();
      return session.instruction(
        operation,
        withDiscovery(operation, params),
        executionOption(operation),
      );
    },
    operation === 'core.ollama.shutdown',
  );
}

const REATTACH_MIN_MS = 500;
const REATTACH_MAX_MS = 30_000;

export function followOllamaEventsOnDaemon(handlers: {
  readonly onItem: (item: CoreOllamaEventsItem) => void;
  readonly onAttached: () => void;
  readonly onDetached?: () => void;
}): () => void {
  let closed = false;
  let connecting = false;
  let delayMs = REATTACH_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { close(): void } | undefined;

  const scheduleReattach = (): void => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      attach();
    }, delayMs);
    timer.unref?.();
    delayMs = Math.min(delayMs * 2, REATTACH_MAX_MS);
  };
  const detach = (): void => {
    const current = active;
    active = undefined;
    current?.close();
    if (current) handlers.onDetached?.();
  };

  function attach(): void {
    if (closed || connecting || active) return;
    connecting = true;
    void connect(EVENTS)
      .then(async (session) => {
        if (closed) return;
        if (session.signal.aborted) {
          scheduleReattach();
          return;
        }
        const handle = await session.openStream(EVENTS, { cursor: null });
        if (closed || session.signal.aborted) {
          handle.close();
          scheduleReattach();
          return;
        }
        let unsubscribe = (): void => undefined;
        const onAbort = (): void => {
          if (active?.close !== close) return;
          detach();
          scheduleReattach();
        };
        const close = (): void => {
          session.signal.removeEventListener('abort', onAbort);
          unsubscribe();
          handle.close();
        };
        active = { close };
        session.signal.addEventListener('abort', onAbort, { once: true });
        unsubscribe = handle.onFrame((frame) => {
          if (active?.close !== close) return;
          if (frame.kind === 'item') {
            handlers.onItem(frame.item);
            return;
          }
          detach();
          scheduleReattach();
        });
        delayMs = REATTACH_MIN_MS;
        handlers.onAttached();
      })
      .catch(() => {
        scheduleReattach();
      })
      .finally(() => {
        connecting = false;
      });
  }

  const stopDispose = onElectronDaemonConnectionsDisposed(() => {
    detach();
    scheduleReattach();
  });
  attach();
  return (): void => {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    stopDispose();
    detach();
  };
}
