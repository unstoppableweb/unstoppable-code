import { parseCanopyRuntimeDescriptor } from '@canopy/core-client/node';
import type {
  OwnerLiveness,
  OwnerLivenessSignal,
} from '@canopy/core-runtime/node/operations';
import type { BackgroundServiceStatus } from '@canopy/desktop-shared/lib/background-service-status';

/** How long reading the published daemon may take before it counts as unknown. */
const PUBLISHED_READ_WITHIN_MS = 1_000;

/** The published daemon's descriptor and its process, as the host reads them. */
export interface PublishedDaemonPorts {
  readonly descriptor: { read(signal: AbortSignal): Promise<unknown> };
  readonly supervisor: {
    inspectProcess(
      pid: number,
      signal: AbortSignal,
    ): Promise<{ readonly startIdentity: string } | null>;
  };
}

export interface OwnerLivenessSources {
  readonly status: () => Promise<BackgroundServiceStatus>;
  readonly onStatusChanged: (listener: () => void) => () => void;
  /** Undefined until a daemon host is set up. */
  readonly published: () => Promise<PublishedDaemonPorts | undefined>;
}

const DEFAULT_SOURCES: OwnerLivenessSources = {
  status: async () =>
    (await import('./electron-daemon-health'))
      .getElectronDaemonHealth()
      .getStatus(),
  onStatusChanged: (listener) => {
    let stop: (() => void) | undefined;
    let stopped = false;
    // Without the health module, admissions still read liveness each time.
    void import('./electron-daemon-health')
      .then(({ getElectronDaemonHealth }) => {
        if (!stopped)
          stop = getElectronDaemonHealth().onStatusChanged(() => listener());
      })
      .catch(() => undefined);
    return (): void => {
      stopped = true;
      stop?.();
    };
  },
  published: async () =>
    (await import('./electron-daemon-access')).peekElectronDaemonHost()?.launch
      .ports,
};

/**
 * Whether the background service holding the operation ledger runs
 * (CAN-6986). Not running only when main's health reports it unavailable
 * and the daemon it published is gone: no descriptor, no process, or another
 * process under its id. Health unavailable over a published process that
 * still runs, or that can't be read, is unconfirmed, so its session must
 * answer. Health ok or reconnecting is running, and never cut short.
 */
export async function readOwnerLiveness(
  sources: OwnerLivenessSources = DEFAULT_SOURCES,
): Promise<OwnerLiveness> {
  if ((await sources.status()).state !== 'unavailable') return 'running';
  const ports = await sources.published();
  if (!ports) return 'unconfirmed';
  const signal = AbortSignal.timeout(PUBLISHED_READ_WITHIN_MS);
  try {
    const raw = await ports.descriptor.read(signal);
    if (raw === null) return 'not-running';
    const published = parseCanopyRuntimeDescriptor(raw);
    if (published === null) return 'unconfirmed';
    const running = await ports.supervisor.inspectProcess(
      published.pid,
      signal,
    );
    return running?.startIdentity === published.startIdentity
      ? 'unconfirmed'
      : 'not-running';
  } catch {
    return 'unconfirmed';
  }
}

/** The daemon-held ledger's liveness signal, for its admissions. */
export function createOwnerLiveness(
  sources: OwnerLivenessSources = DEFAULT_SOURCES,
): OwnerLivenessSignal {
  return {
    read: () => readOwnerLiveness(sources),
    onChange: (listener) => sources.onStatusChanged(listener),
  };
}
