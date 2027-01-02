import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { DiagnosticsLog } from '@canopy/core-runtime/node/observability/diagnostics-log';
import { createSharedRunCommentRegistry } from '@canopy/core-runtime/node/publication/run-comment-registry';
import { createCorePublicationCommentWatchModule } from '@canopy/core-runtime/node/publication/run-comment-watch';
import {
  createCorePublicationCommentWritesModule,
  type SharedRunCommentChat,
} from '@canopy/core-runtime/node/publication/run-comment-writes';
import type { RunSharePorts } from '@canopy/core-runtime/node/publication/run-share';
import { createRunShareRegistrationStore } from '@canopy/core-runtime/node/publication/run-share-registrations';
import type { SharedRunMetadata } from '@canopy/protocol/runs';
import { resolveDaemonChatLegacyPaths } from './chat-host-ports';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { readSharedChatStandings } from './shared-chat-standing';

function unservedScope(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'capability_unavailable',
      message: 'This chat is not served by the background service.',
      details: { reason: 'chat_scope_unserved' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export async function committedSharedRun(
  dataRoot: string,
  chat: SharedRunCommentChat,
): Promise<SharedRunMetadata | null> {
  let read: Awaited<ReturnType<typeof readCommittedChatIndexes>>;
  try {
    await assertDerivedChatStorageConfined(dataRoot, {
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
    });
    read = await readCommittedChatIndexes(
      resolveDaemonChatLegacyPaths(chat.projectId, chat.worktreeId),
    );
  } catch (error) {
    throw unservedScope(error);
  }
  if (!read) throw unservedScope(undefined);
  const tab = read.live.tabs.find((candidate) => candidate.id === chat.chatId);
  return tab?.sharedRun ?? null;
}

const CAPABILITY_REFRESH_MS = 5 * 60_000;
const CAPABILITY_REFRESH_TIMEOUT_MS = 10_000;

export function createCapabilityCheck(deps: {
  readonly read: () => Promise<{
    readonly accountId: string | undefined;
    readonly capabilities: readonly string[] | undefined;
  }>;
  readonly refresh: () => Promise<boolean>;
  readonly now: () => number;
  readonly minRefreshMs?: number;
}): (capability: string, account?: string) => Promise<boolean | null> {
  const lastRefresh = new Map<
    string,
    { readonly at: number; failed: boolean }
  >();
  const refreshing = new Map<string, Promise<boolean>>();
  return async (capability, account) => {
    const first = await deps.read();
    if (account !== undefined && first.accountId !== account) return null;
    let capabilities = first.capabilities;
    const key = first.accountId ?? '';
    if (Array.isArray(capabilities) && !capabilities.includes(capability)) {
      let pending = refreshing.get(key);
      const last = lastRefresh.get(key);
      if (!pending) {
        if (
          last !== undefined &&
          deps.now() - last.at < (deps.minRefreshMs ?? CAPABILITY_REFRESH_MS)
        ) {
          if (last.failed && account !== undefined) return null;
        } else {
          const record = { at: deps.now(), failed: false };
          lastRefresh.set(key, record);
          pending = Promise.resolve()
            .then(() => deps.refresh())
            .then(
              (applied) => applied,
              () => false,
            )
            .then((refreshed) => {
              record.failed = !refreshed;
              return refreshed;
            })
            .finally(() => {
              refreshing.delete(key);
            });
          refreshing.set(key, pending);
        }
      }
      if (pending) {
        const refreshed = await pending;
        if (!refreshed && account !== undefined) return null;
        const after = await deps.read();
        if (account !== undefined && after.accountId !== account) return null;
        capabilities = after.capabilities;
      }
    }
    return Array.isArray(capabilities)
      ? capabilities.includes(capability)
      : null;
  };
}

export function capabilityRefreshOf(
  refresher: Pick<DaemonCloudAccountServices['refresher'], 'refresh'>,
  timeoutMs: number = CAPABILITY_REFRESH_TIMEOUT_MS,
): () => Promise<boolean> {
  return () =>
    refresher
      .refresh(AbortSignal.timeout(timeoutMs))
      .then((result) => result.outcome === 'applied');
}

export function createDaemonPublicationCommentsModule(
  cloudAccount: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  dataRoot: string,
): RuntimeModule {
  return createCorePublicationCommentWritesModule(
    publicationCommentPorts(cloudAccount, cloud, dataRoot),
  );
}

function publicationCommentPorts(
  cloudAccount: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  dataRoot: string,
): Parameters<typeof createCorePublicationCommentWritesModule>[0] {
  return {
    requests: cloudAccount.requests,
    apiPrefix: `/api/v1/${cloud.apiNamespace}`,
    supports: createCapabilityCheck({
      read: async () => {
        const read = await cloudAccount.authority.read();
        const record = read.kind === 'ok' ? read.record : null;
        const capabilities: unknown = record?.entry.capabilities;
        return {
          accountId: record?.accountId ?? undefined,
          capabilities:
            Array.isArray(capabilities) &&
            capabilities.every(
              (item): item is string => typeof item === 'string',
            )
              ? capabilities
              : undefined,
        };
      },
      refresh: () => capabilityRefreshOf(cloudAccount.refresher)(),
      now: () => Date.now(),
    }),
    sharedRun: async (chat) =>
      (await committedSharedRun(dataRoot, chat))?.externalId ?? null,
  };
}

export function createDaemonPublicationCommentWatchModule(options: {
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint;
  readonly dataRoot: string;
  readonly os: string | null;
  readonly diagnostics: DiagnosticsLog;
  readonly prepareShare: RunSharePorts['prepare'];
}): RuntimeModule {
  const record = (
    stream: 'app' | 'session',
    fields: Record<string, unknown>,
  ): void => {
    void options.diagnostics
      .append([
        {
          stream,
          record: {
            version: 1,
            timestamp: new Date().toISOString(),
            ...fields,
          },
        },
      ])
      .catch(() => undefined);
  };
  const recordChatFailure = (chat: SharedRunCommentChat, error: string): void =>
    record('session', {
      kind: 'shared_run_comment_poll_failed',
      sessionKey: `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`,
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
      providerType: 'unknown',
      error,
    });
  return createCorePublicationCommentWatchModule({
    ...publicationCommentPorts(
      options.cloudAccount,
      options.cloud,
      options.dataRoot,
    ),
    chatStandings: (chats) =>
      readSharedChatStandings(options.dataRoot, chats, (chat, error) =>
        recordChatFailure(
          chat,
          `shared chat unreadable: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      ),
    registry: createSharedRunCommentRegistry({
      dataRoot: options.dataRoot,
      platform: options.os,
      onUnreadable: (error) =>
        record('app', {
          kind: 'shared_run_comments_registry_unreadable',
          error,
        }),
    }),
    prepareShare: options.prepareShare,
    shareRegistrations: createRunShareRegistrationStore({
      dataRoot: options.dataRoot,
      platform: options.os,
    }),
    reportPollFailure: ({ chat, error }) => recordChatFailure(chat, error),
    reportSweepFailure: (error) =>
      record('app', {
        kind: 'shared_chat_unshare_sweep_failed',
        error: error instanceof Error ? error.message : String(error),
      }),
  });
}
