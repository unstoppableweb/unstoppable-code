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
import { resolveDaemonChatLegacyPaths } from './chat-host-ports';
import { assertDerivedChatStorageConfined } from './chat-host-reads';

/*
 * CAN-10301 (A1): core.publication.comment.create, .reply and .update on
 * core-daemon, over the CAN-6997 Cloud account request port. A chat names
 * its hosted run through its committed share metadata, read without a scope
 * lease: Electron main commits that metadata before it acknowledges a share,
 * and stays the chat store's only writer. A scope this daemon does not serve,
 * or one still in the legacy (v1) format that only main migrates, is
 * `capability_unavailable` before anything is sent: a typed failure, never an
 * in-process write (a Known limit of CAN-10301).
 */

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

/** The hosted run id in a chat's committed share metadata, or null. */
async function committedSharedRun(
  dataRoot: string,
  chat: SharedRunCommentChat,
): Promise<string | null> {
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
  // A legacy scope: main migrates it on its own read.
  if (!read) throw unservedScope(undefined);
  const tab = read.live.tabs.find((candidate) => candidate.id === chat.chatId);
  return tab?.sharedRun?.externalId ?? null;
}

const CAPABILITY_REFRESH_MS = 5 * 60_000;
const CAPABILITY_REFRESH_TIMEOUT_MS = 10_000;

/**
 * Whether the signed-in account has a Cloud capability; null when there is
 * no list to check, so the route answers for itself. A cached list without
 * it is refreshed once, at most every five minutes per account, before
 * answering no, as main's check did: a capability Cloud just enabled isn't
 * hidden until the periodic account refresh. The window starts when a
 * refresh starts, so a failed one is not retried on every call, and another
 * account's refresh never holds this one back (review 6). A check that
 * overlaps that account's refresh waits for it, rather than answering from
 * the list it is replacing (review 8). A check bound to an account (list
 * and poll) answers null (unknown) after a refresh that failed, never
 * "unsupported", until the window lets it run again; an unbound one (the
 * writes) answers from the cache, so a write still refuses an unlisted
 * capability. A check for another account than the one held answers null,
 * with no refresh under the held key (review 9).
 */
export function createCapabilityCheck(deps: {
  readonly read: () => Promise<{
    readonly accountId: string | undefined;
    readonly capabilities: readonly string[] | undefined;
  }>;
  /** True only when the refresh applied a fresh account snapshot. */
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
          // Inside the window: what the last refresh found stands.
          if (last.failed && account !== undefined) return null;
        } else {
          const record = { at: deps.now(), failed: false };
          lastRefresh.set(key, record);
          // However it fails, even synchronously, the check answers.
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
        // The account the caller named may be gone by now: the request
        // path answers for that, not this account's list (review 10).
        if (account !== undefined && after.accountId !== account) return null;
        capabilities = after.capabilities;
      }
    }
    return Array.isArray(capabilities)
      ? capabilities.includes(capability)
      : null;
  };
}

/**
 * The daemon account refresh as the capability check needs it: true only for
 * an applied snapshot. The port reports offline, unavailable and the rest by
 * resolving, never by rejecting (review 10).
 */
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
      // Bound late: a composition without a refresher fails the refresh,
      // which the check answers like any other failed one.
      refresh: () => capabilityRefreshOf(cloudAccount.refresher)(),
      now: () => Date.now(),
    }),
    sharedRun: (chat) => committedSharedRun(dataRoot, chat),
  };
}

/**
 * CAN-10301 (A2): the comments registry's single writer
 * (`<dataRoot>/shared-run-comments.json`, the file main wrote, unchanged), its
 * poller, and list, markSeen, watch, unwatch, poll and events. Poll failures
 * and an unreadable registry go to the diagnostics log main used to write.
 */
export function createDaemonPublicationCommentWatchModule(options: {
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint;
  readonly dataRoot: string;
  readonly os: string | null;
  readonly diagnostics: DiagnosticsLog;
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
  return createCorePublicationCommentWatchModule({
    ...publicationCommentPorts(
      options.cloudAccount,
      options.cloud,
      options.dataRoot,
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
    reportPollFailure: ({ chat, error }) =>
      record('session', {
        kind: 'shared_run_comment_poll_failed',
        sessionKey: `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`,
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
        providerType: 'unknown',
        error,
      }),
  });
}
