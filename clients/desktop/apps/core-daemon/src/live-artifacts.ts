import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CloudAccountAuthorizationError,
  createCloudAccountAuthorizationPort,
  type CloudAccountAuthorizationPort,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { FeatureFlagEvaluator } from '@canopy/core-runtime/node/feature-flag';
import {
  createLiveArtifactHostedClient,
  createLiveArtifactWebSocket,
  LIVE_ARTIFACT_OPERATIONS_PATH,
  LiveArtifactHostedError,
  LiveArtifactService,
  LiveArtifactShareStore,
  sameLiveArtifactWorkspace,
  type LiveArtifactHostedClient,
  type LiveArtifactHostedPost,
  type LiveArtifactPortGuardDeps,
  type LiveArtifactServiceDeps,
} from '@canopy/core-runtime/node/live-artifacts';
import {
  CORE_LIVE_ARTIFACT_HOST_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_ARTIFACT_HOST_QUERY_DEFINITIONS,
  CORE_LIVE_ARTIFACT_HOST_STREAM_DEFINITIONS,
  LIVE_ARTIFACT_HOST_ERROR_CODES,
  LIVE_ARTIFACT_HOST_PEER_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  createLiveArtifactHostChannel,
  liveArtifactHostRefusal,
  requireLiveArtifactPeer,
  type LiveArtifactHostChannel,
  type LiveArtifactHostChannelOptions,
  type LiveArtifactHostQuestions,
} from './live-artifact-host-channel';
import { createDaemonLiveArtifactPortGuard } from './live-artifact-port-guard';
import { withCloudEnvelopeRejection } from './pipeline-share-targets';

export const DAEMON_LIVE_ARTIFACT_PEER_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [LIVE_ARTIFACT_HOST_PEER_GRANT];

export const DAEMON_LIVE_ARTIFACT_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_LIVE_ARTIFACT_HOST_QUERY_DEFINITIONS),
  ...Object.keys(CORE_LIVE_ARTIFACT_HOST_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_LIVE_ARTIFACT_HOST_STREAM_DEFINITIONS),
];

const REQUEST_TIMEOUT_MS = 20_000;
const ACCOUNT_RETRY = { firstMs: 5_000, maxMs: 60_000 };
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface DaemonLiveArtifacts {
  readonly module: RuntimeModule;
  readonly channel: LiveArtifactHostChannel;
  settled(): Promise<void>;
  close(): void;
}

export interface DaemonLiveArtifactsOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly account: DaemonCloudAccountServices | undefined;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly flags: Pick<FeatureFlagEvaluator, 'isEnabled' | 'onSnapshotChanged'>;
  readonly log: LiveArtifactServiceDeps['log'];
  readonly fetch?: typeof fetch;
  readonly guard?: (
    questions: LiveArtifactHostQuestions,
  ) => LiveArtifactPortGuardDeps;
  readonly socketFactory?: LiveArtifactServiceDeps['socketFactory'];
  readonly timing?: LiveArtifactServiceDeps['timing'];
  readonly accountRetry?: { readonly firstMs: number; readonly maxMs: number };
  readonly channel?: Pick<
    LiveArtifactHostChannelOptions,
    'now' | 'maxPending' | 'timeoutMs'
  >;
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  try {
    const parsed: unknown = JSON.parse(text + decoder.decode());
    return parsed;
  } catch {
    return undefined;
  }
}

function hostedClient(
  auth: CloudAccountAuthorizationPort,
  credentialGeneration: number,
  cloud: DaemonCloudEndpoint,
  fetcher: typeof fetch,
): LiveArtifactHostedClient {
  const post: LiveArtifactHostedPost = async (body) => {
    const lease = await auth
      .lease(credentialGeneration)
      .catch((error: unknown) => {
        const ended =
          error instanceof CloudAccountAuthorizationError &&
          (error.reason === 'signed-out' || error.reason === 'session-expired');
        throw new LiveArtifactHostedError({
          kind: ended ? 'unauthenticated' : 'unavailable',
        });
      });
    try {
      const headers = new Headers({
        Accept: 'application/json',
        'Content-Type': 'application/json',
      });
      lease.apply(headers);
      const response = await fetcher(
        `${cloud.baseUrl}${LIVE_ARTIFACT_OPERATIONS_PATH}`,
        {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      return { status: response.status, body: await readJson(response) };
    } finally {
      lease.release();
    }
  };
  return createLiveArtifactHostedClient(post);
}

export function createDaemonLiveArtifacts(
  options: DaemonLiveArtifactsOptions,
): DaemonLiveArtifacts {
  const { account, cloud } = options;
  const auth =
    account && createCloudAccountAuthorizationPort(account.authority);
  const fetcher =
    account && withCloudEnvelopeRejection(account.authority, options.fetch);

  let accountUnread = false;
  const currentAccount: LiveArtifactServiceDeps['account'] = async () => {
    if (!auth || !fetcher || !cloud) return null;
    const read = await auth.current();
    if (read.kind === 'inactive') return null;
    if (read.kind !== 'ok') throw new Error('The account is unavailable.');
    if (!read.hasCredential || read.accountId === null) return null;
    return {
      accountId: read.accountId,
      client: hostedClient(auth, read.credentialGeneration, cloud, fetcher),
    };
  };

  const readAccount: LiveArtifactServiceDeps['account'] = async () => {
    accountUnread = true;
    const read = await currentAccount();
    accountUnread = false;
    return read;
  };

  const accountRetry = options.accountRetry ?? ACCOUNT_RETRY;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = accountRetry.firstMs;
  const stopRetry = (): void => {
    if (retry !== null) clearTimeout(retry);
    retry = null;
  };
  const resume = (): void => {
    stopRetry();
    void service
      .resume()
      .catch(() => undefined)
      .then(() => {
        if (!accountUnread) {
          retryDelay = accountRetry.firstMs;
          return;
        }
        if (!enabled() || retry !== null) return;
        retry = setTimeout(resume, retryDelay);
        retry.unref?.();
        retryDelay = Math.min(retryDelay * 2, accountRetry.maxMs);
      });
  };
  const channel: LiveArtifactHostChannel = createLiveArtifactHostChannel({
    ...options.channel,
    onAttached: () => {
      retryDelay = accountRetry.firstMs;
      resume();
    },
    onDetached: () => {
      stopRetry();
      service.stopAll();
    },
  });
  const { questions } = channel;
  const enabled = (): boolean =>
    channel.attached() &&
    options.flags.isEnabled(CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key);
  const store = new LiveArtifactShareStore({
    dataRoot: options.dataRoot,
    rename: renameWithRetry,
  });
  const settled = (): Promise<void> => store.settled();
  const service: LiveArtifactService = new LiveArtifactService({
    account: readAccount,
    enabled,
    deviceId: () => questions.relayDeviceId(),
    store,
    guard:
      options.guard?.(questions) ??
      createDaemonLiveArtifactPortGuard({ questions, os: options.os }),
    socketFactory: options.socketFactory ?? createLiveArtifactWebSocket,
    log: options.log,
    ...(options.timing === undefined ? {} : { timing: options.timing }),
  });
  const unsubscribe = [
    options.flags.onSnapshotChanged(resume),
    ...(auth ? [auth.onAccountChanged(resume)] : []),
  ];

  const requireAttached = (context: CanopyHandlerContext): void => {
    requireLiveArtifactPeer(context);
    if (channel.attached()) return;
    throw new CanopyOperationError({
      ...liveArtifactHostRefusal('unavailable').payload,
      code: LIVE_ARTIFACT_HOST_ERROR_CODES.notAttached,
    });
  };

  const module = defineRuntimeModule({
    name: 'core.liveArtifactHost',
    plane: 'core',
    services: [
      {
        name: 'core.liveArtifactHost.shares',
        plane: 'core',
        stop: { 6: settled },
      },
    ],
    definitions: {
      queries: CORE_LIVE_ARTIFACT_HOST_QUERY_DEFINITIONS,
      instructions: CORE_LIVE_ARTIFACT_HOST_INSTRUCTION_DEFINITIONS,
      streams: CORE_LIVE_ARTIFACT_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.liveArtifactHost.served.list': (params, context) => {
          requireAttached(context);
          const served =
            enabled() && service.servingAccountId === params.accountId;
          return Promise.resolve({
            artifacts: served
              ? service
                  .list()
                  .filter((entry) =>
                    sameLiveArtifactWorkspace(
                      entry.workspace,
                      params.workspace,
                    ),
                  )
              : [],
          });
        },
      },
      instructions: {
        'core.liveArtifactHost.share': (params, context) => {
          requireAttached(context);
          const { _meta, ...input } = params;
          return service.share({
            ...input,
            idempotencyKey: _meta.idempotencyKey,
          });
        },
        'core.liveArtifactHost.rename': (params, context) => {
          requireLiveArtifactPeer(context);
          return service.rename({
            accountId: params.accountId,
            artifactId: params.artifactId,
            title: params.title,
            idempotencyKey: params._meta.idempotencyKey,
          });
        },
        'core.liveArtifactHost.unshare': (params, context) => {
          requireLiveArtifactPeer(context);
          return service.unshare({
            accountId: params.accountId,
            artifactId: params.artifactId,
            idempotencyKey: params._meta.idempotencyKey,
          });
        },
        'core.liveArtifactHost.wake': (_params, context) => {
          requireAttached(context);
          service.wake();
          return Promise.resolve({});
        },
        ...channel.handlers.instructions,
      },
      streams: channel.handlers.streams,
    },
  });

  return {
    module,
    channel,
    settled,
    close: () => {
      stopRetry();
      for (const stop of unsubscribe) stop();
      channel.close();
      service.stopAll();
      auth?.dispose();
    },
  };
}
