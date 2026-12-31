import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CoreFeatureFlagHandlers } from '@canopy/core-runtime/feature-flag';
import {
  FEATURE_FLAG_ERROR_CODES,
  FEATURE_FLAG_GRANTS,
  featureFlagTargetingFor,
  type CanopyCallerDescriptor,
  type FeatureFlagDesktopState,
  type FeatureFlagTargetingPublishParams,
} from '@canopy/protocol/canopy-core';
import type { LabsExperimentChoiceRequest } from '@canopy/protocol/experiments';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import { markUnreachable } from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_FEATURE_FLAG_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const SNAPSHOT = 'core.featureFlag.snapshot.get';
const EVENTS = 'core.featureFlag.events';
const DESKTOP_EVENTS = { scope: 'desktop', cursor: null } as const;
const PUBLISH = 'core.featureFlag.targeting.publish';
const REFRESH = 'core.featureFlag.context.refresh';
const RETRY = 'core.featureFlag.retry.request';
const LABS_CHOICE = 'core.featureFlag.labs.choice.set';
const LABS_EVENTS = 'core.featureFlag.labs.events';
const LABS_OPEN = { cursor: null } as const;
const DEADLINE_MS = 20_000;
const bounded = (): { metadata: { deadlineAt: string } } => ({
  metadata: { deadlineAt: new Date(Date.now() + DEADLINE_MS).toISOString() },
});
function openWithin<T extends { close(): void }>(
  open: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  const opening = open(abort.signal);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(canopyUnavailableError('Feature flags did not answer in time.'));
      abort.abort();
      void opening.then((late) => late.close()).catch(() => undefined);
    }, DEADLINE_MS);
    void opening.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonFeatureFlags(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_FEATURE_FLAG_PLATFORMS[platform] === true;
}

const toOperationError = (error: unknown): unknown =>
  error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;

export type FeatureFlagDaemonClient = Pick<
  ElectronDaemonClient,
  'query' | 'instruction' | 'openStream' | 'signal' | 'manifest'
>;

const owner = new AbortController();
const holdsDesktopGrant = (client: FeatureFlagDaemonClient): boolean =>
  client.manifest.has('operations', PUBLISH);
const notLaunchingDesktop = (): CanopyOperationError =>
  canopyUnavailableError(
    'Feature flags wait until this app owns the background service.',
  );

type FeatureFlagSession = {
  readonly client: FeatureFlagDaemonClient;
  close(): Promise<void>;
};
type Grants = CanopyCallerDescriptor['grants'];
const MIRROR_GRANTS: Grants = [
  FEATURE_FLAG_GRANTS.read,
  FEATURE_FLAG_GRANTS.desktop,
];
const RELAY_GRANTS: Grants = [FEATURE_FLAG_GRANTS.read];

async function attachSession(
  clientInstanceId: string,
  grants: Grants,
): Promise<FeatureFlagSession> {
  if (!selectDaemonFeatureFlags())
    throw canopyUnavailableError(
      'Feature flags are served by the background service on this platform.',
    );
  getElectronDaemonHealth().setConsumerEnabled('feature_flags', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants,
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

const STAND_DOWN_GAPS_MS = [1_000, 2_000, 5_000, 15_000, 45_000] as const;
let standDown: { probes: number; nextProbeAt: number } | null = null;
let probing: Promise<FeatureFlagDaemonClient> | null = null;
let relayHeld: FeatureFlagSession | null = null;
const relayStreamEnds = new Set<(error: CanopyOperationError) => void>();
const endRelayStreams = (error: CanopyOperationError): void => {
  for (const end of Array.from(relayStreamEnds)) end(error);
};

function releaseRelay(): void {
  const held = relayHeld;
  relayHeld = null;
  endRelayStreams(notLaunchingDesktop());
  void held?.close().catch(() => undefined);
}

let relayFence = { pending: false, raised: 0 };
export function fenceDaemonFeatureFlagRelay(pending: boolean): void {
  relayFence = { pending, raised: relayFence.raised + (pending ? 1 : 0) };
  if (pending) endRelayStreams(switchingAccounts());
}
const relayFenced = (raised: number): boolean =>
  relayFence.pending || relayFence.raised !== raised;
const switchingAccounts = (): CanopyOperationError =>
  canopyUnavailableError('Feature flags are switching accounts.');

function standDownMirror(): CanopyOperationError {
  const probes = standDown?.probes ?? 0;
  const gap = STAND_DOWN_GAPS_MS[Math.min(probes, 4)] ?? 45_000;
  standDown = { probes: probes + 1, nextProbeAt: Date.now() + gap };
  releaseRelay();
  return notLaunchingDesktop();
}

export function resetDaemonFeatureFlagSessions(): void {
  standDown = null;
  probing = null;
  relayFence = { pending: false, raised: relayFence.raised + 1 };
  releaseRelay();
}

async function attachMirror(): Promise<FeatureFlagDaemonClient | null> {
  const session = await attachSession(
    'electron-main:feature-flags',
    MIRROR_GRANTS,
  );
  if (holdsDesktopGrant(session.client)) return session.client;
  await session.close().catch(() => undefined);
  return null;
}

async function defaultSession(): Promise<FeatureFlagDaemonClient> {
  if (standDown && Date.now() < standDown.nextProbeAt)
    throw notLaunchingDesktop();
  probing ??= probeMirror().finally(() => {
    probing = null;
  });
  return probing;
}

async function probeMirror(): Promise<FeatureFlagDaemonClient> {
  let client = await attachMirror();
  if (!client && peekElectronDaemonHost()?.owner.hasSpawned() !== true) {
    const { getDaemonOwnerSession } = await import('./electron-daemon-owner');
    try {
      await getDaemonOwnerSession();
    } catch {
      throw standDownMirror();
    }
  }
  client ??= await attachMirror();
  if (!client) throw standDownMirror();
  standDown = null;
  return client;
}

async function relayDefaultSession(): Promise<FeatureFlagDaemonClient> {
  if (standDown) throw notLaunchingDesktop();
  const session = await attachSession(
    'electron-main:feature-flags-relay',
    RELAY_GRANTS,
  );
  if (standDown) {
    if (session !== relayHeld) await session.close().catch(() => undefined);
    throw notLaunchingDesktop();
  }
  relayHeld = session;
  return session.client;
}

export interface FeatureFlagDaemonTransport {
  publishTargeting(params: FeatureFlagTargetingPublishParams): Promise<void>;
  refresh(mode: 'refresh' | 'invalidate'): Promise<FeatureFlagDesktopState>;
  requestRetry(trigger: 'window_focus' | 'power_resume'): Promise<void>;
  setChoice(request: LabsExperimentChoiceRequest): Promise<unknown>;
  subscribe(
    onState: (state: FeatureFlagDesktopState) => void,
    onEnd: () => void,
  ): Promise<() => void>;
}

export function createDaemonFeatureFlagTransport(
  session: () => Promise<FeatureFlagDaemonClient> = defaultSession,
  labs?: (snapshot: unknown) => void,
): FeatureFlagDaemonTransport {
  const call = async <T>(
    run: (client: FeatureFlagDaemonClient) => Promise<T>,
  ): Promise<T> => {
    const client = await session();
    try {
      return await run(client);
    } catch (error) {
      throw toOperationError(error);
    }
  };
  return {
    publishTargeting: (params) =>
      call(async (client) => {
        const revision = client.manifest.schemaRevisions?.get(PUBLISH) ?? 0;
        await client.instruction(
          PUBLISH,
          featureFlagTargetingFor(revision, params),
          bounded(),
        );
      }),
    refresh: (mode) =>
      call((client) => client.instruction(REFRESH, { mode }, bounded())),
    setChoice: (request) =>
      call((client) => client.instruction(LABS_CHOICE, request, bounded())),
    requestRetry: (trigger) =>
      call(async (client) => {
        await client.instruction(RETRY, { trigger }, bounded());
      }),
    subscribe: (onState, onEnd) =>
      call(async (client) => {
        const handle = await openWithin((signal) =>
          labs
            ? (client.openStream(LABS_EVENTS, LABS_OPEN, { signal }) as never)
            : client.openStream(EVENTS, DESKTOP_EVENTS, { signal }),
        );
        let closed = false;
        const stop = (): boolean => {
          if (closed) return false;
          closed = true;
          client.signal.removeEventListener('abort', ended);
          handle.close();
          return true;
        };
        const ended = (): void => {
          if (stop()) onEnd();
        };
        client.signal.addEventListener('abort', ended, { once: true });
        if (client.signal.aborted) ended();
        handle.onFrame((frame) => {
          if (closed) return;
          if (frame.kind === 'end') ended();
          else if ('snapshot' in frame.item) labs?.(frame.item.snapshot);
          else if (frame.item.desktop) onState(frame.item.desktop);
        });
        return (): void => void stop();
      }),
  };
}

function desktopScopeRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: FEATURE_FLAG_ERROR_CODES.DESKTOP_SCOPE_REFUSED,
    message:
      'The desktop feature flag scope is only for the launching desktop.',
    details: { reason: 'DESKTOP_SCOPE_REFUSED' },
    retry: { kind: 'never' },
  });
}

export function createDaemonFeatureFlagRelay(): CoreFeatureFlagHandlers {
  const relaySession = async (): Promise<FeatureFlagDaemonClient> => {
    try {
      return await relayDefaultSession();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw canopyUnavailableError(
        'Feature flags are unavailable while the background service is unreachable.',
      );
    }
  };
  return {
    queries: {
      [SNAPSHOT]: async (params, context) => {
        if (params.scope === 'desktop') throw desktopScopeRefused();
        const raised = relayFence.raised;
        if (relayFenced(raised)) throw switchingAccounts();
        const client = await relaySession();
        try {
          const snapshot = await client.query(SNAPSHOT, params, {
            signal: context.signal,
          });
          if (relayFenced(raised)) throw switchingAccounts();
          return snapshot;
        } catch (error) {
          throw toOperationError(error);
        }
      },
    },
    streams: {
      [EVENTS]: async (params, context, sink) => {
        if (params.scope === 'desktop') throw desktopScopeRefused();
        const raised = relayFence.raised;
        if (relayFenced(raised)) throw switchingAccounts();
        const client = await relaySession();
        const handle = await client
          .openStream(EVENTS, params, { signal: context.signal })
          .catch((error: unknown) => {
            throw toOperationError(error);
          });
        if (relayFenced(raised)) {
          handle.close();
          throw switchingAccounts();
        }
        let open = true;
        const close = (): void => {
          if (!open) return;
          open = false;
          client.signal.removeEventListener('abort', lost);
          relayStreamEnds.delete(ends);
          handle.close();
        };
        const ends = (error: CanopyOperationError): void => {
          if (!open) return;
          close();
          sink.end('error', error.payload);
        };
        const lost = (): void =>
          ends(
            canopyUnavailableError('The background service connection closed.'),
          );
        relayStreamEnds.add(ends);
        client.signal.addEventListener('abort', lost, { once: true });
        if (client.signal.aborted) lost();
        handle.onFrame((frame) => {
          if (!open) return;
          if (frame.kind === 'end') {
            close();
            sink.end(frame.outcome, frame.error ?? undefined);
            return;
          }
          if (sink.emitAt(frame.cursor, frame.item) === null) close();
        });
        return close;
      },
    },
  };
}
