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

const ADOPTION_BOUND_MS = 5_000;
let adoption: Promise<boolean> | undefined;
const onLateAdoption = new Set<() => void>();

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
    if (!adopted && (await adoptSurvivingDaemon()))
      return acquireSession(operation, true);
    probeAfter = performance.now() + 60_000;
    noteUnavailable(operation, 'operation not advertised');
    throw error;
  }
}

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

export async function getGatewayCatalogOnDaemon(
  expectedSource: CoreModelGatewayCatalogSource | null,
): Promise<CoreModelGatewayCatalogState> {
  const session = await connect(GET);
  return session.query(GET, { expectedSource });
}

export async function retryGatewayCatalogOnDaemon(
  expectedSource: CoreModelGatewayCatalogSource | null,
): Promise<CoreModelGatewayCatalogRetryResult> {
  const session = await connect(RETRY, true);
  return session.instruction(RETRY, { expectedSource });
}

const REATTACH_MIN_MS = 500;
const REATTACH_MAX_MS = 30_000;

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
