import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyStreamSink,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  readCloudAccountAccess,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CampaignConfigStore,
  SERVED_CAMPAIGN_CONFIG_FILE,
  SpaceNotificationCloudError,
  SpaceNotificationKeys,
  SpaceNotificationPolicyService,
  type CampaignConfigSnapshot,
  type SpaceNotificationSourceListing,
} from '@canopy/core-runtime/node/notifications';
import {
  CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS,
  CORE_NOTIFICATION_QUERY_DEFINITIONS,
  CORE_NOTIFICATION_STREAM_DEFINITIONS,
  NOTIFICATION_ERROR_CODES,
  NOTIFICATION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

/** Only the launching desktop's proven peer (Electron main) gets it. */
export const DAEMON_NOTIFICATION_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [NOTIFICATION_GRANTS.desktop];

/** Focus-triggered refreshes are coalesced to at most one per window. */
const FOCUS_SYNC_MIN_INTERVAL_MS = 10_000;

class InvalidSpacePolicyResponseError extends SpaceNotificationCloudError {
  readonly reason = 'invalid_response';

  constructor() {
    super(null);
    this.message = `Notification spaces request failed (${this.reason}).`;
  }
}

function warn(message: string, error: unknown): void {
  process.stderr.write(
    `${message}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}

function closed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: NOTIFICATION_ERROR_CODES.CLOSED,
    message: 'Notifications are shutting down.',
    retry: { kind: 'never' },
  });
}

/** Every frame is the whole state, so a stream always opens on the current one. */
function follow<T>(
  sink: CanopyStreamSink<T>,
  epoch: string,
  current: () => { revision: number; item: T },
  subscribe: (listener: () => void) => () => void,
): Promise<() => void> {
  let stop = (): void => undefined;
  const emit = (): void => {
    const { revision, item } = current();
    if (sink.emitAt({ daemonEpoch: epoch, sequence: revision }, item) === null)
      stop();
  };
  stop = subscribe(emit);
  emit();
  return Promise.resolve(stop);
}

/**
 * Space notification policy and served campaign config on core-daemon
 * (CAN-9905). The daemon is the one writer of both replicas and syncs the
 * policy with the Cloud under its own account (CAN-6997); Electron main
 * publishes its spaces as host facts and mirrors both read-only. OS
 * delivery, quiet hours and the campaign scheduler stay in Electron.
 */
export function createDaemonNotificationsModule(options: {
  readonly dataRoot: string;
  readonly account?: Pick<DaemonCloudAccountServices, 'requests' | 'authority'>;
  readonly cloud: DaemonCloudEndpoint | null;
  /** Local-only builds fetch no campaign document. */
  readonly localOnly: boolean;
  readonly fetch?: typeof fetch;
}): { module: RuntimeModule; policy: SpaceNotificationPolicyService } {
  const { account, cloud } = options;
  const keys = new SpaceNotificationKeys();
  let facts: {
    producerId: string;
    listing: SpaceNotificationSourceListing;
  } | null = null;
  let lastFocusSyncAt = 0;
  let disposed = false;
  const policy = new SpaceNotificationPolicyService({
    account: async (): Promise<string | null> => {
      if (!account || !cloud) return null;
      const read = await readCloudAccountAccess(account.authority);
      if (read.kind !== 'ok' || !read.hasCredential || read.guest) return null;
      return read.accountId;
    },
    onAccountChanged: (listener): (() => void) =>
      account?.requests.onAccountChanged(listener) ?? ((): void => undefined),
    keys,
    // Nothing is registered before main publishes its spaces.
    producerId: (): Promise<string> =>
      facts
        ? Promise.resolve(facts.producerId)
        : Promise.reject(new Error('No spaces were published yet.')),
    listSources: (): Promise<SpaceNotificationSourceListing> =>
      Promise.resolve(facts?.listing ?? { sources: [], complete: false }),
    request: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const method = init?.method === 'PATCH' ? 'PATCH' : 'POST';
      const result = await account?.requests.request({
        audience: {
          operation: 'core.notification.spacePolicy',
          key: randomUUID(),
        },
        method,
        path,
        ...(typeof init?.body === 'string' && {
          body: JSON.parse(init.body) as unknown,
        }),
      });
      // Policy reads use the producer sync POST. The account port streams
      // both POST and PATCH with CLOUD_ACCOUNT_MAX_RESPONSE_BYTES (5 MiB),
      // cancelling before JSON parse on overflow. Keep its typed refusal.
      if (result?.kind === 'refused' && result.reason === 'invalid_response')
        throw new InvalidSpacePolicyResponseError();
      const status = result?.kind === 'response' ? result.status : null;
      if (status !== null && status >= 200 && status < 300)
        return result?.kind === 'response' ? (result.body as T) : (null as T);
      throw new SpaceNotificationCloudError(status);
    },
    dir: (): string => join(options.dataRoot, 'space-notification-policy'),
    platform: process.platform,
    now: (): number => Date.now(),
    warn,
  });
  const campaigns = new CampaignConfigStore({
    filePath: join(options.dataRoot, SERVED_CAMPAIGN_CONFIG_FILE),
    platform: process.platform,
    url:
      cloud && !options.localOnly
        ? `${cloud.baseUrl}/api/v1/${cloud.apiNamespace}/notification-campaigns`
        : null,
    ...(options.fetch && { fetch: options.fetch }),
  });
  let policyRevision = 0;
  const policyListeners = new Set<() => void>();
  policy.subscribe(() => {
    policyRevision += 1;
    for (const listener of [...policyListeners]) listener();
  });
  let started: Promise<void> | null = null;
  const start = (): Promise<void> => {
    if (disposed) throw closed();
    started ??= policy.start().catch((error: unknown) => {
      warn('[space-notifications] start failed', error);
    });
    return started;
  };
  const epoch = randomUUID();
  let campaignSnapshot: CampaignConfigSnapshot = {
    revision: 0,
    document: null,
  };
  const module = defineRuntimeModule({
    name: 'core.notification',
    plane: 'core',
    definitions: {
      queries: CORE_NOTIFICATION_QUERY_DEFINITIONS,
      instructions: CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS,
      streams: CORE_NOTIFICATION_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.notification.campaignConfig.get': async (params) => {
          if (disposed) throw closed();
          // Not awaited: a slow endpoint never holds the cached answer.
          if (params.refresh) void campaigns.refresh();
          return (campaignSnapshot = await campaigns.get());
        },
      },
      instructions: {
        'core.notification.spacePolicy.refresh': async (params) => {
          await start();
          return policy.refresh(params);
        },
        'core.notification.spacePolicy.set': async (params) => {
          await start();
          return policy.set(params);
        },
        'core.notification.spacePolicy.spaces.publish': async (params) => {
          await start();
          keys.replace(params.spaces);
          facts = {
            producerId: params.producerId,
            listing: {
              sources: params.spaces.map(({ workspaceId, spaceId }) => ({
                workspaceId,
                spaceId,
              })),
              complete: params.complete,
            },
          };
          if (params.reason === 'facts') return {};
          if (params.reason === 'focus') {
            const now = Date.now();
            if (now - lastFocusSyncAt < FOCUS_SYNC_MIN_INTERVAL_MS) return {};
            lastFocusSyncAt = now;
          }
          void policy.sync();
          return {};
        },
      },
      streams: {
        'core.notification.spacePolicy.events': async (
          _params,
          _context,
          sink,
        ) => {
          await start();
          return follow(
            sink,
            epoch,
            () => ({
              revision: policyRevision,
              item: { snapshot: policy.getSnapshot() },
            }),
            (listener) => {
              policyListeners.add(listener);
              return (): void => void policyListeners.delete(listener);
            },
          );
        },
        'core.notification.campaignConfig.events': async (
          _params,
          _context,
          sink,
        ) => {
          if (disposed) throw closed();
          campaignSnapshot = await campaigns.get();
          return follow(
            sink,
            epoch,
            () => ({
              revision: campaignSnapshot.revision,
              item: campaignSnapshot,
            }),
            (listener) =>
              campaigns.onChanged((next) => {
                campaignSnapshot = next;
                listener();
              }),
          );
        },
      },
    },
    services: [
      {
        name: 'core.notification.spacePolicy',
        plane: 'core',
        stop: {
          3: (): Promise<void> => {
            disposed = true;
            policy.stop();
            return Promise.resolve();
          },
        },
      },
    ],
  });
  return { module, policy };
}
