import type { CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_MODEL_GATEWAY_CATALOG_GRANT,
  type CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  type CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  type CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreModelGatewayCatalogRetryResult,
  type CoreModelGatewayCatalogState,
  type CoreModelGatewayCatalogSource,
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
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's AI Gateway model catalog on core-daemon (CAN-9909). The
 * daemon owns the refresh (TTL timer, backoff, Retry) and is the desktop's
 * one writer of the catalog cache, on macOS, Linux and Windows, over main's
 * proven peer. Main follows `core.model.gatewayCatalog.events` and applies
 * each catalog; nothing fetches or writes in process. An unreachable or
 * latched daemon throws {@link GatewayCatalogDaemonUnavailableError}.
 */
export const DAEMON_MODEL_GATEWAY_CATALOG_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonModelGatewayCatalog(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_MODEL_GATEWAY_CATALOG_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** The daemon could not take the call. */
export class GatewayCatalogDaemonUnavailableError extends Error {
  constructor() {
    super("The app's background service is unavailable.");
    this.name = 'GatewayCatalogDaemonUnavailableError';
  }
}

type GatewayCatalogDaemonClient = Pick<
  CanopyClient<
    typeof CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
    typeof CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
    typeof CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS
  >,
  'query' | 'instruction' | 'openStream' | 'signal' | 'manifest'
>;

const owner = new AbortController();
let probeAfter = 0;
const GET = 'core.model.gatewayCatalog.get' as const;
const RETRY = 'core.model.gatewayCatalog.retry' as const;
const EVENTS = 'core.model.gatewayCatalog.events' as const;

/** How long a catalog call waits on an owner adoption it started. */
const ADOPTION_BOUND_MS = 5_000;
let adoption: Promise<boolean> | undefined;
const onLateAdoption = new Set<() => void>();

/**
 * A daemon this app did not spawn (a CLI-started one that another lease,
 * such as workspace records, keeps alive) offers the catalog only to its
 * launching desktop's proven peer. Adopts its owner credential, as
 * createElectronDaemonRouteSessions does, so the next handshake proves the
 * peer (CAN-9905). True when adopted within the bound; an adoption that
 * lands later ends the back-off and wakes the followers.
 */
function adoptSurvivingDaemon(): Promise<boolean> {
  adoption ??= new Promise<boolean>((resolve) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      resolve(false);
    }, ADOPTION_BOUND_MS);
    timer.unref?.();
    getDaemonOwnerSession({ reprobe: true }).then(
      () => {
        clearTimeout(timer);
        resolve(true);
        if (!late) return;
        probeAfter = 0;
        for (const wake of Array.from(onLateAdoption)) wake();
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  }).finally(() => {
    adoption = undefined;
  });
  return adoption;
}

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('AI Gateway model catalog operation unavailable', {
    operation,
    reason,
  });
}

async function acquireSession(
  operation: string,
  adopted = false,
): Promise<GatewayCatalogDaemonClient> {
  // The model picker's catalog reads through the same service as harness
  // overrides; no consumer of its own (the consumer list is Val-owned).
  getElectronDaemonHealth().setConsumerEnabled('model_harness_overrides', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable(operation, 'another data root spelling');
    throw new GatewayCatalogDaemonUnavailableError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:model-gateway-catalog',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
  };
  let notOffered = false;
  try {
    const acquired = await getElectronDaemonConnections().get(
      caller,
      owner.signal,
      {
        // After an adoption, a fresh handshake carries the peer proof.
        reprobe: adopted,
        acceptClient: ({ manifest }) => {
          notOffered = !(
            manifest.has('streams', EVENTS) &&
            manifest.has('operations', GET) &&
            manifest.has('operations', RETRY)
          );
          return !notOffered;
        },
      },
    );
    return acquired.client;
  } catch (error) {
    if (!notOffered) throw error;
    // Refused before any lease: adopt once, then reprobe.
    if (!adopted && (await adoptSurvivingDaemon()))
      return acquireSession(operation, true);
    // Even acquiring and immediately releasing a lease would reset the
    // CLI daemon's idle grace. Cool down all callers, including explicit
    // Retry, for longer than that grace.
    probeAfter = performance.now() + 60_000;
    noteUnavailable(operation, 'operation not advertised');
    throw error;
  }
}

/**
 * `userRetry`: the picker's Retry is an explicit user action, so it is tried
 * even while the health latch spares passive reads a respawn, as app quit's
 * Ollama stop is. Platform selection still applies.
 */
async function connect(
  operation: string,
  userRetry = false,
): Promise<GatewayCatalogDaemonClient> {
  if (performance.now() < probeAfter)
    throw new GatewayCatalogDaemonUnavailableError();
  const platform = hostPlatform();
  const selected = userRetry
    ? platform !== null &&
      DAEMON_MODEL_GATEWAY_CATALOG_PLATFORMS[platform] === true
    : selectDaemonModelGatewayCatalog();
  if (!selected) {
    noteUnavailable(operation, 'not selected');
    throw new GatewayCatalogDaemonUnavailableError();
  }
  try {
    return await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('model_harness_overrides', reason);
      noteUnavailable(operation, reason);
      throw new GatewayCatalogDaemonUnavailableError();
    }
    throw error;
  }
}

/** The daemon's catalog state; throws when the daemon can't be reached. */
export async function getGatewayCatalogOnDaemon(
  expectedSource: CoreModelGatewayCatalogSource | null,
): Promise<CoreModelGatewayCatalogState> {
  const session = await connect(GET);
  return session.query(GET, { expectedSource });
}

/** The picker's Retry: fetches now on the daemon while nothing has loaded. */
export async function retryGatewayCatalogOnDaemon(
  expectedSource: CoreModelGatewayCatalogSource | null,
): Promise<CoreModelGatewayCatalogRetryResult> {
  const session = await connect(RETRY, true);
  return session.instruction(RETRY, { expectedSource });
}

const REATTACH_MIN_MS = 500;
const REATTACH_MAX_MS = 30_000;

/**
 * Follows `core.model.gatewayCatalog.events` while main runs. Each
 * (re)attach calls `onAttached` so the caller reads the state again; a
 * dropped stream or a failed attach reattaches with backoff and calls
 * `onUnavailable`. Never falls back to anything in process.
 */
export function followGatewayCatalogOnDaemon(
  handlers: {
    readonly onItem: (item: CoreModelGatewayCatalogState) => void;
    readonly onAttached: () => void;
    readonly onUnavailable: () => void;
  },
  expectedSource: CoreModelGatewayCatalogSource | null,
): () => void {
  let closed = false;
  let connecting = false;
  let delayMs = REATTACH_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { close(): void } | undefined;

  const scheduleReattach = (): void => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        attach();
      },
      Math.max(delayMs, Math.ceil(probeAfter - performance.now())),
    );
    timer.unref?.();
    delayMs = Math.min(delayMs * 2, REATTACH_MAX_MS);
  };
  const detach = (): void => {
    const current = active;
    active = undefined;
    current?.close();
  };
  const lost = (): void => {
    detach();
    if (!closed) handlers.onUnavailable();
    scheduleReattach();
  };

  function attach(): void {
    if (closed || connecting || active) return;
    connecting = true;
    void connect(EVENTS)
      .then(async (session) => {
        if (closed) return;
        if (session.signal.aborted) {
          lost();
          return;
        }
        const handle = await session.openStream(EVENTS, {
          cursor: null,
          expectedSource,
        });
        if (closed || session.signal.aborted) {
          handle.close();
          if (!closed) lost();
          return;
        }
        let unsubscribe = (): void => undefined;
        const onAbort = (): void => {
          if (active?.close !== close) return;
          lost();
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
          lost();
        });
        delayMs = REATTACH_MIN_MS;
        handlers.onAttached();
      })
      .catch(() => {
        if (!closed) handlers.onUnavailable();
        scheduleReattach();
      })
      .finally(() => {
        connecting = false;
      });
  }

  const stopDispose = onElectronDaemonConnectionsDisposed(() => {
    if (active) lost();
  });
  const wake = (): void => {
    if (closed || active || connecting) return;
    clearTimeout(timer);
    timer = undefined;
    delayMs = REATTACH_MIN_MS;
    attach();
  };
  onLateAdoption.add(wake);
  attach();
  return (): void => {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    onLateAdoption.delete(wake);
    stopDispose();
    detach();
  };
}

export const gatewayCatalogDaemonRoute = {
  follow: followGatewayCatalogOnDaemon,
  get: getGatewayCatalogOnDaemon,
  retry: retryGatewayCatalogOnDaemon,
};
