import { parseCanopyRuntimeDescriptor } from '@canopy/core-client/node';
import type {
  OwnerLiveness,
  OwnerLivenessSignal,
} from '@canopy/core-runtime/node/operations';
import type { BackgroundServiceStatus } from '@canopy/desktop-shared/lib/background-service-status';

const PUBLISHED_READ_WITHIN_MS = 1_000;

interface PublishedDaemonPorts {
  readonly descriptor: { read(signal: AbortSignal): Promise<unknown> };
  readonly supervisor: {
    inspectProcess(
      pid: number,
      signal: AbortSignal,
    ): Promise<{ readonly startIdentity: string } | null>;
  };
}

interface OwnerLivenessSources {
  readonly status: () => Promise<BackgroundServiceStatus>;
  readonly onStatusChanged: (listener: () => void) => () => void;
  readonly published: () => Promise<PublishedDaemonPorts | undefined>;
}

const SOURCES: OwnerLivenessSources = {
  status: async () =>
    (await import('./electron-daemon-health'))
      .getElectronDaemonHealth()
      .getStatus(),
  onStatusChanged: (listener) => {
    let stop: (() => void) | undefined;
    let stopped = false;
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

async function readOwnerLiveness(): Promise<OwnerLiveness> {
  if ((await SOURCES.status()).state !== 'unavailable') return 'running';
  const ports = await SOURCES.published();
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

export function createOwnerLiveness(): OwnerLivenessSignal {
  return {
    read: readOwnerLiveness,
    onChange: (listener) => SOURCES.onStatusChanged(listener),
  };
}
