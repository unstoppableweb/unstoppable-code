import {
  AgentPortError,
  type AgentTranscriptReadOwner,
} from '@canopy/agent-actions';
import {
  ConformanceLedgerRefusal,
  createConformanceFeedLedger,
  createConformanceTranscriptStore,
} from '@canopy/agent-actions/conformance';
import { managedDelegationErrorPayload } from '@canopy/protocol/canopy-core';
import {
  parseAgentDelegationSpawnRequest,
  parseMessageDelegateRequest,
  type AgentDelegationResult,
} from '@canopy/protocol/delegation';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  refuse,
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
} from '@/lib/web-core/operations';
import type { WebManagedDelegationPortDeps } from '../web-managed-delegation-port';
import { webAgentTurnRequestId } from '../host-context';
import type {
  AgentArmedChatWatcher,
  AgentArmedScheduledWakeup,
  AgentChatWatcherPort,
  AgentProjectChatAddress,
  AgentProjectChatScope,
  AgentWatcherDeleteStatus,
  AgentWatcherRecord,
} from '@canopy/agent-actions';
import type {
  AgentConformanceWorldControl,
  ConformanceWorld,
} from '@canopy/agent-actions/conformance';
import type { ModelCatalogOption } from '@canopy/protocol/models';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import type { WebAgentActionHost } from '../host-context';
import type { AgentManagedDelegationPort } from '@canopy/agent-actions';
import type {
  WebAgentBackend,
  WebAgentChat,
  WebAgentCreateChatInput,
  WebAgentTask,
} from '../web-environment-port';
import type { WebTranscriptReadSource } from '../web-transcript-read-port';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { CloudLedgerError } from '@/lib/ledger/cloud-writer';
import type { WebFeedLedger } from '../web-feed-port';
import type { WebSettingsGatewayReads } from '../web-settings-port';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import type {
  GitHubUserClient,
  OpenedGitHubUserClient,
} from '@/lib/github/user-client';

export function apiUser(
  overrides: Partial<CurrentCanopyApiUser> = {},
): CurrentCanopyApiUser {
  return {
    apiKeyId: 1,
    apiKeySource: 'COWORK_SESSION',
    id: 7,
    externalId: 'user-7',
    name: 'Ada',
    email: 'ada@example.com',
    image: null,
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    organizationIds: [],
    organizationTeamIds: [],
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    sessionToken: {
      tokenHash: 'hash',
      coreSessionId: 'session-1',
      spentCredits: '0',
      ceilingCredits: null,
    },
    ...overrides,
  };
}

export function ownedChat(overrides: Partial<OwnedChat> = {}): OwnedChat {
  return {
    workspaceId: 'W1',
    workspaceCoreSandboxId: null,
    chatId: 'C1',
    coreAgentSessionId: 'session-1',
    accountId: 'account-1',
    userId: 7,
    ownerIsGuest: false,
    activeCapabilityBundleDigest: null,
    pendingCapabilityBundleDigest: null,
    capabilityBundleStateVersion: 0,
    protocolVersion: 2,
    catalogBrand: 'canopy',
    workspaceOwnerOrganization: null,
    ...overrides,
  };
}

export function webHost(
  world: ConformanceWorld,
  overrides: Partial<WebAgentActionHost> = {},
): WebAgentActionHost {
  return {
    user: apiUser(),
    chat: ownedChat({
      workspaceId: world.current.workspaceId,
      chatId: world.current.chatId,
    }),
    scope: { ...world.current },
    workspaceName: world.workspace.name,
    agentSpawnDepth: world.callerDepth,
    managedDelegation: false,
    brandId: 'canopy',
    brand: world.brand,
    ...overrides,
  };
}

interface FakeChat extends Omit<WebAgentChat, 'state'> {
  state: WebAgentChat['state'];
  lastResponse: string | null;
}

/**
 * An in-memory cloud backend over the conformance world: worktrees are
 * tasks, and writes are idempotent on the ids the port derives.
 */
export function createFakeBackend(world: ConformanceWorld): WebAgentBackend & {
  readonly creates: WebAgentCreateChatInput[];
  readonly posts: { chatId: string; text: string; clientRequestId: string }[];
  readonly forks: { forkClaimId: string; depth: number; parent: string }[];
  /** Whether the turn submitted under a request id has finished. */
  turnFinished(clientRequestId: string): boolean;
  /** Every post the backend was asked for, retries included, in order. */
  readonly postAttempts: { clientRequestId: string; retryUncertain: boolean }[];
  /**
   * The next post is accepted but its answer is lost: it fails with a
   * retryable timeout, and, as with a capability bundle whose acceptance is
   * unknown, a post under its request id is refused as unavailable until a
   * retry asks to recover the accepted turn (`retryUncertain`).
   */
  loseNextPostResponse(): void;
  /** World changes between a call and its retry, as the suite makes them. */
  readonly control: Omit<
    AgentConformanceWorldControl,
    | 'advanceClock'
    | 'holdNextChatStart'
    | 'holdNextMessagePost'
    | 'failNextLimitCommit'
  >;
  /**
   * Finishes the oldest running or queued turn of a chat and returns the
   * request id it was submitted under (null for one no agent submitted),
   * or undefined when the chat had no turn.
   */
  finishTurn(chatId: string): string | null | undefined;
  /** A chat of the world's project, by canonical ids, as a project read finds it. */
  projectChat(
    address: AgentProjectChatAddress,
  ): { readonly state: WebAgentChat['state'] } | undefined;
  /** Whether a project, and task when named, is one the owner may watch. */
  projectScope(scope: AgentProjectChatScope): boolean;
  /**
   * A person starts a chat in the world's project, in a task or as a new
   * one, with a first message whose turn is running.
   */
  startPersonChat(taskId: string | null): AgentProjectChatAddress;
} {
  const workspaceId = world.workspace.workspaceId;
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const tasks: WebAgentTask[] = world.worktrees.map((worktree) => ({
    taskId: worktree.worktreeId,
    title: worktree.name,
    createdAt,
    archived: false,
  }));
  const chats: FakeChat[] = [
    ...world.chats.map((chat) => ({
      chatId: chat.chatId,
      workspaceId,
      taskId: chat.worktreeId,
      title: chat.title,
      state: chat.state,
      modelId: chat.modelId,
      createdAt,
      lastResponse: chat.lastResponse,
    })),
    {
      chatId: world.foreign.chatId,
      workspaceId: world.foreign.workspaceId,
      taskId: world.foreign.worktreeId,
      title: 'Foreign chat',
      state: 'idle',
      modelId: world.defaultModelId,
      createdAt,
      lastResponse: null,
    },
  ];
  const creates: WebAgentCreateChatInput[] = [];
  const posts: { chatId: string; text: string; clientRequestId: string }[] = [];
  const forks: { forkClaimId: string; depth: number; parent: string }[] = [];
  const postedRequests = new Set<string>();
  const postAttempts: { clientRequestId: string; retryUncertain: boolean }[] =
    [];
  const acceptanceUnknown = new Set<string>();
  let loseNextPost = false;
  // Core names a turn and its user message; one request names the same ones.
  const turnIds = (clientRequestId: string) => ({
    turnId: `turn-${clientRequestId}`,
    messageId: `message-${clientRequestId}`,
  });
  let transcriptReadCount = 0;
  const withdrawnModels = new Set<string>();

  const startChat = (
    chatId: string,
    taskId: string | null,
    modelId: string,
  ): { chatId: string; taskId: string } => {
    const existing = chats.find((chat) => chat.chatId === chatId);
    if (existing) return { chatId, taskId: existing.taskId };
    const task = taskId ?? chatId;
    if (taskId === null) {
      tasks.push({ taskId: chatId, title: null, createdAt, archived: false });
    }
    chats.push({
      chatId,
      workspaceId,
      taskId: task,
      title: null,
      state: 'running',
      modelId,
      createdAt,
      lastResponse: null,
    });
    return { chatId, taskId: task };
  };

  const models = (): ModelCatalogOption[] =>
    world.models.map((model) => ({
      id: model.id,
      label: model.label,
      provider: model.provider,
      kind: 'model',
      available: !withdrawnModels.has(model.id),
      isDefault: model.id === world.defaultModelId,
      supportedThinkingLevels: [...model.thinkingLevels],
    }));

  // Each chat's running turn and the turns queued behind it, by request id.
  const turns = new Map<string, (string | null)[]>(
    chats
      .filter((chat) => chat.state === 'running')
      .map((chat) => [chat.chatId, [null]]),
  );
  const finishedRequests = new Set<string>();
  const finishTurn = (chatId: string): string | null | undefined => {
    const queue = turns.get(chatId) ?? [];
    if (queue.length === 0) return undefined;
    const finished = queue.shift();
    if (finished) finishedRequests.add(finished);
    const chat = chats.find((entry) => entry.chatId === chatId);
    if (chat && queue.length === 0 && chat.state === 'running')
      chat.state = 'idle';
    return finished ?? null;
  };
  let personChats = 0;
  return {
    creates,
    posts,
    forks,
    postAttempts,
    // The owner's only project is the world's: a foreign one is another
    // owner's, which project reads answer as missing.
    projectChat: (address) => {
      if (address.projectId !== workspaceId) return undefined;
      const chat = chats.find(
        (entry) =>
          entry.workspaceId === workspaceId &&
          entry.taskId === address.taskId &&
          entry.chatId === address.chatId,
      );
      return chat === undefined ? undefined : { state: chat.state };
    },
    projectScope: (scope) =>
      scope.projectId === workspaceId &&
      (scope.taskId === undefined ||
        tasks.some((task) => task.taskId === scope.taskId && !task.archived)),
    startPersonChat: (taskId) => {
      personChats += 1;
      const started = startChat(
        `person-chat-${String(personChats)}`,
        taskId,
        world.defaultModelId,
      );
      turns.set(started.chatId, [null]);
      return { projectId: workspaceId, ...started };
    },
    turnFinished: (clientRequestId): boolean =>
      finishedRequests.has(clientRequestId),
    loseNextPostResponse: (): void => {
      loseNextPost = true;
    },
    finishTurn,
    control: {
      transcriptReadCount: (): number => transcriptReadCount,
      // The backend holds no watchers; a host with a watcher port reports
      // what that port fired instead.
      completeTurn: (chatId): Promise<readonly string[]> => {
        finishTurn(chatId);
        return Promise.resolve([]);
      },
      firedWatchers: (): Promise<readonly string[]> => Promise.resolve([]),
      archiveChat: (chatId): Promise<void> => {
        const chat = chats.find((entry) => entry.chatId === chatId);
        if (chat) chat.state = 'archived';
        return Promise.resolve();
      },
      withdrawModel: (modelId): Promise<void> => {
        withdrawnModels.add(modelId);
        return Promise.resolve();
      },
    },
    workspace: () =>
      Promise.resolve({
        name: world.workspace.name,
        kind: world.workspace.kind,
        repositories: world.workspace.repositories,
      }),
    listTasks: (host, page) => {
      const live =
        host.scope.workspaceId === workspaceId
          ? tasks.filter((task) => !task.archived)
          : [];
      const start = page.cursor === undefined ? 0 : Number(page.cursor);
      const end = start + page.pageSize;
      return Promise.resolve({
        items: live.slice(start, end),
        nextCursor: end < live.length ? String(end) : null,
      });
    },
    getTask: (host, taskId) =>
      Promise.resolve(
        host.scope.workspaceId === workspaceId
          ? (tasks.find((task) => task.taskId === taskId) ?? null)
          : null,
      ),
    listChats: (host, taskId, page) => {
      const listed = chats.filter(
        (chat) =>
          chat.workspaceId === host.scope.workspaceId && chat.taskId === taskId,
      );
      const start = page.cursor === undefined ? 0 : Number(page.cursor);
      const end = start + page.pageSize;
      return Promise.resolve({
        items: listed.slice(start, end),
        nextCursor: end < listed.length ? String(end) : null,
      });
    },
    findChat: (_host, chatId) =>
      Promise.resolve(chats.find((chat) => chat.chatId === chatId) ?? null),
    lastResponse: (_host, chatId) => {
      transcriptReadCount += 1;
      return Promise.resolve(
        chats.find((chat) => chat.chatId === chatId)?.lastResponse ?? null,
      );
    },
    createChat: (_host, input, tookEffect) => {
      creates.push(input);
      const started = startChat(
        input.externalId,
        input.taskChatExternalId,
        input.model?.id ?? world.defaultModelId,
      );
      tookEffect();
      return Promise.resolve(started);
    },
    postMessage: (_host, input, tookEffect) => {
      const chat = chats.find((entry) => entry.chatId === input.chatId);
      if (!chat) return Promise.reject(new Error('chat not found'));
      postAttempts.push({
        clientRequestId: input.clientRequestId,
        retryUncertain: input.retryUncertain === true,
      });
      if (acceptanceUnknown.has(input.clientRequestId)) {
        if (input.retryUncertain !== true) {
          return Promise.reject(
            new AgentPortError(
              'surface_unavailable',
              'A capability update is being delivered. Try this turn again shortly.',
              true,
            ),
          );
        }
        // The retry recovers the turn Core accepted.
        acceptanceUnknown.delete(input.clientRequestId);
        tookEffect();
        return Promise.resolve({
          delivery: chat.state === 'running' ? 'queued' : 'submitted',
          ...turnIds(input.clientRequestId),
        });
      }
      const replay = postedRequests.has(input.clientRequestId);
      postedRequests.add(input.clientRequestId);
      if (!replay) {
        posts.push(input);
        turns.set(chat.chatId, [
          ...(turns.get(chat.chatId) ?? []),
          input.clientRequestId,
        ]);
      }
      const delivery = chat.state === 'running' ? 'queued' : 'submitted';
      chat.state = 'running';
      tookEffect();
      if (loseNextPost) {
        loseNextPost = false;
        acceptanceUnknown.add(input.clientRequestId);
        return Promise.reject(
          new AgentPortError('timeout', 'The request timed out.', true),
        );
      }
      return Promise.resolve({ delivery, ...turnIds(input.clientRequestId) });
    },
    listModels: () =>
      Promise.resolve({
        models: models(),
        defaultModelId: world.defaultModelId,
      }),
    forkChat: (host, input, tookEffect) => {
      forks.push({
        forkClaimId: input.forkClaimId,
        depth: input.lineage.depth,
        parent: input.lineage.parentChatId,
      });
      const started = startChat(
        `fork-${input.forkClaimId}`,
        null,
        host.chat.modelDefinitionId ?? world.defaultModelId,
      );
      tookEffect();
      return Promise.resolve(started);
    },
    stopTurns: (host, input) => {
      const chat = chats.find(
        (entry) =>
          entry.chatId === input.chatId &&
          entry.workspaceId === host.scope.workspaceId &&
          // As getOwnedChat, the session lookup skips archived chats.
          entry.state !== 'archived',
      );
      if (!chat) return Promise.reject(new Error('chat not found'));
      // The running turn ends, and with cancelQueued every turn behind it.
      const queue = turns.get(chat.chatId) ?? [];
      const ended = input.cancelQueued
        ? queue.length
        : Math.min(1, queue.length);
      for (let index = 0; index < ended; index += 1) finishTurn(chat.chatId);
      return Promise.resolve({
        interrupted: ended > 0,
        cancelledQueued: Math.max(0, ended - 1),
      });
    },
    archiveChat: (host, chatId) => {
      const chat = chats.find(
        (entry) =>
          entry.chatId === chatId &&
          entry.workspaceId === host.scope.workspaceId,
      );
      if (!chat) return Promise.reject(new Error('chat not found'));
      const archived = chat.state !== 'archived';
      chat.state = 'archived';
      return Promise.resolve({ archived });
    },
  };
}

interface FakeWatcher {
  watcherId: string;
  record: AgentWatcherRecord;
  /** The chat whose turn fires it; null on a new-chat watcher. */
  chatId: string | null;
  ownerChatId: string;
  label: string | null;
  followUpInstruction: string | null;
  /** The request id of the turn a write-bound watcher waits for. */
  boundClientRequestId: string | null;
}

/**
 * In-memory chat watchers owned per calling chat, with the cloud service's
 * arming rules: an identical active watcher of the calling chat (same
 * trigger, target, label, and follow-up) is returned instead of a second
 * one unless `allowDuplicate` is set, and arming a key again returns the
 * watcher it armed or was deduped onto, also after that one fired, until it
 * is deleted. Project targets resolve through `projectChat` and
 * `projectScope`; anything else is `not_found`, as the cloud port answers
 * another owner's project.
 */
export function createFakeWatcherPort(
  options: {
    /**
     * Whether the turn submitted under a request id has already finished.
     * A watcher bound to such a turn fires as it is armed or returned for
     * its key, as the cloud poller fires it on its next look.
     */
    turnFinished?: (clientRequestId: string) => boolean;
    projectChat?: (
      address: AgentProjectChatAddress,
    ) => { readonly state: WebAgentChat['state'] } | undefined;
    projectScope?: (scope: AgentProjectChatScope) => boolean;
    /** The clock wakeups are due by, in milliseconds; offered only with it. */
    now?: () => number;
  } = {},
): AgentChatWatcherPort<WebAgentActionHost> & {
  readonly watchers: FakeWatcher[];
  /**
   * The watchers a finished turn fires, removed as they fire: unbound ones
   * on the chat, and bound ones waiting for that turn's request id.
   */
  fire(chatId: string, finished: string | null): string[];
  /**
   * The new-chat watchers a chat's start fires, removed as they fire: those
   * whose scope holds it, never the started chat's own.
   */
  chatStarted(address: AgentProjectChatAddress): string[];
  /** Every watcher fired so far, in order, including at arm time. */
  readonly firedLog: readonly string[];
  /**
   * The wakeups due by `now`, removed as they fire, in due order, as the
   * cloud poller delivers each once.
   */
  fireDueWakeups(): string[];
} {
  const watchers: FakeWatcher[] = [];
  const byKey = new Map<string, AgentArmedChatWatcher>();
  // A fired watcher is still the one its key armed; a deleted one is not.
  const fired = new Set<string>();
  const firedLog: string[] = [];
  const turnFinished = options.turnFinished ?? ((): boolean => false);
  const projectChat = options.projectChat ?? ((): undefined => undefined);
  const projectScope = options.projectScope ?? ((): boolean => false);
  let sequence = 0;
  const fireOne = (watcher: FakeWatcher): void => {
    watchers.splice(watchers.indexOf(watcher), 1);
    fired.add(watcher.watcherId);
    firedLog.push(watcher.watcherId);
  };
  /** Fire a bound watcher whose turn already finished; never a later one. */
  const fireIfTurnEnded = (watcherId: string): void => {
    const watcher = watchers.find((entry) => entry.watcherId === watcherId);
    if (watcher === undefined || watcher.boundClientRequestId === null) return;
    if (turnFinished(watcher.boundClientRequestId)) fireOne(watcher);
  };
  /** The watcher a key armed, while it is live or after it fired. */
  const replayOf = (key: string): AgentArmedChatWatcher | undefined => {
    const replay = byKey.get(key);
    return replay !== undefined &&
      (watchers.some((watcher) => watcher.watcherId === replay.watcherId) ||
        fired.has(replay.watcherId))
      ? replay
      : undefined;
  };
  /**
   * Arm a watcher, or return an identical unbound active one of the calling
   * chat (same trigger, target, label, and follow-up) unless duplicates are
   * allowed or the watcher is bound.
   */
  const arm = (
    key: string,
    watcher: Omit<FakeWatcher, 'watcherId' | 'record'> & {
      /** The record the watcher lists as, under its id. */
      record: (watcherId: string) => AgentWatcherRecord;
      /** Its target, which a duplicate shares. */
      target: unknown;
    },
    allowDuplicate: boolean,
  ): AgentArmedChatWatcher => {
    const duplicate =
      allowDuplicate || watcher.boundClientRequestId !== null
        ? undefined
        : watchers.find(
            (existing) =>
              existing.boundClientRequestId === null &&
              existing.ownerChatId === watcher.ownerChatId &&
              existing.record.trigger === watcher.record('').trigger &&
              JSON.stringify(existing.record.target) ===
                JSON.stringify(watcher.target) &&
              existing.label === watcher.label &&
              existing.followUpInstruction === watcher.followUpInstruction,
          );
    if (duplicate) {
      const deduped = { watcherId: duplicate.watcherId, created: false };
      byKey.set(key, deduped);
      return deduped;
    }
    sequence += 1;
    const watcherId = `watcher-${String(sequence)}`;
    const { record, target: _target, ...rest } = watcher;
    void _target;
    watchers.push({ ...rest, watcherId, record: record(watcherId) });
    const armed = { watcherId, created: true };
    byKey.set(key, armed);
    fireIfTurnEnded(watcherId);
    return armed;
  };
  const boundRequest = (
    forWrite: { idempotencyKey: string } | undefined,
    host: WebAgentActionHost,
  ): string | null =>
    forWrite === undefined
      ? null
      : webAgentTurnRequestId(host.user.id, forWrite.idempotencyKey);
  // Pending wakeups, as the cloud service dedupes them: per calling chat,
  // by delay and follow-up instruction.
  const wakeups: (FakeWatcher & { dueAt: number; delaySeconds: number })[] = [];
  const now = options.now;
  const armScheduledWakeup: AgentChatWatcherPort<WebAgentActionHost>['armScheduledWakeup'] =
    now === undefined
      ? undefined
      : (input, call) => {
          const ownerChatId = call.host.chat.chatId;
          const followUpInstruction = input.followUpInstruction ?? null;
          const armedOf = (
            wakeup: (typeof wakeups)[number],
            created: boolean,
          ): AgentArmedScheduledWakeup => ({
            watcherId: wakeup.watcherId,
            created,
            target: {
              delaySeconds: wakeup.delaySeconds,
              scheduledFor: new Date(wakeup.dueAt).toISOString(),
            },
            label: wakeup.label ?? '',
          });
          const replay = byKey.get(input.idempotencyKey);
          const replayed =
            replay === undefined
              ? undefined
              : wakeups.find((entry) => entry.watcherId === replay.watcherId);
          if (replay !== undefined && replayed !== undefined)
            return Promise.resolve(armedOf(replayed, replay.created));
          const pending = wakeups.find(
            (entry) =>
              entry.ownerChatId === ownerChatId &&
              entry.delaySeconds === input.delaySeconds &&
              entry.followUpInstruction === followUpInstruction,
          );
          if (pending !== undefined) {
            byKey.set(input.idempotencyKey, {
              watcherId: pending.watcherId,
              created: false,
            });
            return Promise.resolve(armedOf(pending, false));
          }
          sequence += 1;
          const watcherId = `wakeup-${String(sequence)}`;
          const dueAt = now() + input.delaySeconds * 1000;
          const label = `Wake up in ${String(input.delaySeconds)} seconds`;
          const wakeup = {
            watcherId,
            record: {
              watcherId,
              trigger: 'scheduled_wakeup' as const,
              target: {
                delaySeconds: input.delaySeconds,
                scheduledFor: new Date(dueAt).toISOString(),
              },
              label,
            },
            chatId: null,
            ownerChatId,
            label,
            followUpInstruction,
            boundClientRequestId: null,
            dueAt,
            delaySeconds: input.delaySeconds,
          };
          wakeups.push(wakeup);
          byKey.set(input.idempotencyKey, { watcherId, created: true });
          return Promise.resolve(armedOf(wakeup, true));
        };
  return {
    watchers,
    firedLog,
    fireDueWakeups: (): string[] => {
      const at = now?.() ?? 0;
      const due = wakeups
        .filter((wakeup) => wakeup.dueAt <= at)
        .sort((a, b) => a.dueAt - b.dueAt);
      for (const wakeup of due) {
        wakeups.splice(wakeups.indexOf(wakeup), 1);
        fired.add(wakeup.watcherId);
        firedLog.push(wakeup.watcherId);
      }
      return due.map((wakeup) => wakeup.watcherId);
    },
    ...(armScheduledWakeup === undefined ? {} : { armScheduledWakeup }),
    fire: (chatId, finished): string[] => {
      const firing = watchers.filter(
        (watcher) =>
          watcher.chatId === chatId &&
          (watcher.boundClientRequestId === null ||
            watcher.boundClientRequestId === finished),
      );
      for (const watcher of firing) fireOne(watcher);
      return firing.map((watcher) => watcher.watcherId);
    },
    chatStarted: (address): string[] => {
      const firing = watchers.filter(
        (watcher) =>
          watcher.record.trigger === 'project_new_chat_started' &&
          watcher.ownerChatId !== address.chatId &&
          watcher.record.target.projectId === address.projectId &&
          (watcher.record.target.taskId === undefined ||
            watcher.record.target.taskId === address.taskId),
      );
      for (const watcher of firing) fireOne(watcher);
      return firing.map((watcher) => watcher.watcherId);
    },
    // The neutral world has no runs, so none is one the caller may watch.
    armPipelineCompletion: (input) =>
      Promise.reject(
        new AgentPortError(
          'not_found',
          `No workflow run this chat started has the id ${input.target.executionId}.`,
        ),
      ),
    armChatCompletion: (input, call) => {
      const replay = replayOf(input.idempotencyKey);
      if (replay !== undefined) {
        // A returned watcher whose turn ended fires now; a fired one stays.
        fireIfTurnEnded(replay.watcherId);
        return Promise.resolve(replay);
      }
      return Promise.resolve(
        arm(
          input.idempotencyKey,
          {
            record: (watcherId) => ({
              watcherId,
              trigger: 'worktree_chat_completion',
              target: { ...input.target },
              label: input.label ?? null,
            }),
            target: input.target,
            chatId: input.target.chatId,
            ownerChatId: call.host.chat.chatId,
            label: input.label ?? null,
            followUpInstruction: input.followUpInstruction ?? null,
            boundClientRequestId: boundRequest(input.forWrite, call.host),
          },
          input.allowDuplicate === true,
        ),
      );
    },
    armProjectChatCompletion: (input, call) => {
      const replay = replayOf(input.idempotencyKey);
      if (replay !== undefined) {
        fireIfTurnEnded(replay.watcherId);
        return Promise.resolve(replay);
      }
      const chat = projectChat(input.target);
      if (chat === undefined || chat.state === 'archived')
        return Promise.reject(
          new AgentPortError('not_found', 'The chat was not found.'),
        );
      if (
        chat.state !== 'running' &&
        !input.armForNextCompletion &&
        input.forWrite === undefined
      )
        return Promise.reject(
          new AgentPortError(
            'invalid_target',
            `Chat ${input.target.chatId} is idle. Set armForNextCompletion: true to watch its next turn.`,
          ),
        );
      return Promise.resolve(
        arm(
          input.idempotencyKey,
          {
            record: (watcherId) => ({
              watcherId,
              trigger: 'project_task_chat_completion',
              target: { ...input.target },
              label: input.label ?? null,
            }),
            target: input.target,
            chatId: input.target.chatId,
            ownerChatId: call.host.chat.chatId,
            label: input.label ?? null,
            followUpInstruction: input.followUpInstruction ?? null,
            boundClientRequestId: boundRequest(input.forWrite, call.host),
          },
          input.allowDuplicate === true,
        ),
      );
    },
    armProjectNewChatStarted: (input, call) => {
      const replay = replayOf(input.idempotencyKey);
      if (replay !== undefined) return Promise.resolve(replay);
      if (!projectScope(input.target))
        return Promise.reject(
          new AgentPortError('not_found', 'The project was not found.'),
        );
      return Promise.resolve(
        arm(
          input.idempotencyKey,
          {
            record: (watcherId) => ({
              watcherId,
              trigger: 'project_new_chat_started',
              target: { ...input.target },
              label: input.label ?? null,
            }),
            target: input.target,
            chatId: null,
            ownerChatId: call.host.chat.chatId,
            label: input.label ?? null,
            followUpInstruction: input.followUpInstruction ?? null,
            boundClientRequestId: null,
          },
          input.allowDuplicate === true,
        ),
      );
    },
    list: (call) =>
      Promise.resolve(
        [...watchers, ...wakeups]
          .filter((watcher) => watcher.ownerChatId === call.host.chat.chatId)
          .map((watcher) => watcher.record),
      ),
    delete: (ids, call) =>
      Promise.resolve(
        ids.map(
          (
            watcherId,
          ): { watcherId: string; status: AgentWatcherDeleteStatus } => {
            const owned = (watcher: FakeWatcher): boolean =>
              watcher.watcherId === watcherId &&
              watcher.ownerChatId === call.host.chat.chatId;
            const wakeup = wakeups.findIndex(owned);
            if (wakeup >= 0) {
              wakeups.splice(wakeup, 1);
              return { watcherId, status: 'deleted' };
            }
            const index = watchers.findIndex(owned);
            if (index < 0) return { watcherId, status: 'not_found' };
            watchers.splice(index, 1);
            return { watcherId, status: 'deleted' };
          },
        ),
      ),
  };
}

/**
 * The web core transcript reads over the neutral retained-run store, so the
 * conformance suite drives the cloud port's owner, cursor and refusal
 * contract. The store answers delegation runs, which cloud chats do not
 * have yet; it stands in for the web core as desktop's fixture stands in
 * for its chat state port. Store refusals arrive as the web core's.
 */
export function createFakeTranscriptSource(
  world: ConformanceWorld,
  backend: Pick<WebAgentBackend, 'findChat'>,
): { source: WebTranscriptReadSource; readCount: () => number } {
  const store = createConformanceTranscriptStore(world);
  const refused = (
    error: unknown,
    method: `core.${string}`,
    hasCursor: boolean,
  ): never => {
    if (!(error instanceof AgentPortError)) throw error;
    throw error.code === 'invalid_target'
      ? hasCursor
        ? refuse('failed_precondition', 'Stale cursor.', {
            code: `${method}.staleCursor`,
          })
        : refuse('invalid_argument', 'Invalid read.')
      : refuse('not_found', 'Not found.');
  };
  const ownerOf = (scope: {
    workspaceId: string;
    worktreeId: string;
    chatId: string;
  }): AgentTranscriptReadOwner => ({ scope });
  return {
    readCount: () => store.readCount(),
    source: {
      ownedChat: async (host, workspaceId, chatId) => {
        const chat = await backend.findChat(host, chatId);
        return chat === null || chat.workspaceId !== workspaceId
          ? null
          : { chatId: chat.chatId, taskId: chat.taskId };
      },
      page: (_host, params) => {
        const { target } = params;
        if (target?.kind !== 'delegation')
          return Promise.reject(
            refuse('capability_unavailable', 'Primary pages are unused.'),
          );
        try {
          return Promise.resolve(
            store.page(
              {
                target,
                ...(params.cursor === undefined
                  ? {}
                  : { cursor: params.cursor }),
              },
              ownerOf(params.scope),
            ),
          );
        } catch (error) {
          return refused(
            error,
            'core.chat.transcript.page',
            params.cursor !== undefined,
          );
        }
      },
      content: (_host, params) => {
        try {
          return Promise.resolve(
            store.content(
              {
                target: params.target ?? {
                  kind: 'primary',
                  chatId: params.scope.chatId,
                },
                messageId: params.messageId,
                blockOrdinal: params.blockOrdinal,
                field: params.field,
                fieldSource: params.fieldSource ?? 'stored',
                offset: params.offset,
                limit: params.limit,
              },
              ownerOf(params.scope),
            ),
          );
        } catch (error) {
          return refused(error, 'core.chat.content.read', false);
        }
      },
      blocks: (_host, params) => {
        try {
          return Promise.resolve(
            store.blocks(
              {
                target: params.target ?? {
                  kind: 'primary',
                  chatId: params.scope.chatId,
                },
                messageId: params.messageId,
                ...(params.firstBlockOrdinal === undefined
                  ? {}
                  : { firstBlockOrdinal: params.firstBlockOrdinal }),
                ...(params.cursor === undefined
                  ? {}
                  : { cursor: params.cursor }),
                limit: params.limit,
                projection: 'bounded-v1',
              },
              ownerOf(params.scope),
            ),
          );
        } catch (error) {
          return refused(
            error,
            'core.chat.transcript.blocks.page',
            params.cursor !== undefined,
          );
        }
      },
    },
  };
}

type WorldPullRequestStatus =
  ConformanceWorld['pullRequests']['readable'][number]['status'];

const ROLLUP_STATES = {
  success: 'SUCCESS',
  failure: 'FAILURE',
  pending: 'PENDING',
  none: null,
} as const;

/** The head commit's rollup GitHub would report for a world status. */
function rollupFor(checks: WorldPullRequestStatus['checks']): unknown {
  if (!checks.available || checks.total === 0) return null;
  const run = (name: string, status: string, conclusion: string | null) => ({
    __typename: 'CheckRun',
    name,
    status,
    conclusion,
  });
  const failed = Array.from({ length: checks.failed }, (_, index) =>
    run(checks.failedNames[index] ?? `failed-${index}`, 'COMPLETED', 'FAILURE'),
  );
  const passed = Array.from({ length: checks.passed }, (_, index) =>
    index === 0
      ? { __typename: 'StatusContext', context: 'status-0', state: 'SUCCESS' }
      : run(`passed-${index}`, 'COMPLETED', 'SUCCESS'),
  );
  const pending = Array.from({ length: checks.pending }, (_, index) =>
    run(`pending-${index}`, 'IN_PROGRESS', null),
  );
  return {
    state: ROLLUP_STATES[checks.state],
    contexts: {
      totalCount: checks.total,
      nodes: [...passed, ...failed, ...pending],
    },
  };
}

/** GitHub's GraphQL answer for a world pull request. */
function pullRequestStatusBody(status: WorldPullRequestStatus): unknown {
  const withheld = !status.checks.available;
  return {
    data: {
      repository: {
        pullRequest: {
          url: status.url,
          title: status.title,
          state: status.state === 'open' ? 'OPEN' : status.state.toUpperCase(),
          merged: status.state === 'merged',
          isDraft: status.isDraft,
          headRefName: status.headBranch,
          baseRefName: status.baseBranch,
          headRefOid: status.headSha,
          headRepository:
            status.headRepository === null
              ? null
              : { nameWithOwner: status.headRepository },
          mergeable: status.mergeable.toUpperCase(),
          reviewDecision: status.reviewDecision?.toUpperCase() ?? null,
          mergeQueueEntry: status.mergeQueue.inQueue
            ? { position: status.mergeQueue.position }
            : null,
          commits: withheld
            ? null
            : {
                nodes: [
                  { commit: { statusCheckRollup: rollupFor(status.checks) } },
                ],
              },
        },
      },
    },
    ...(withheld
      ? {
          errors: [
            {
              type: 'FORBIDDEN',
              path: ['repository', 'pullRequest', 'commits'],
            },
          ],
        }
      : {}),
  };
}

/**
 * The owner's GitHub as GraphQL answers it for the world's pull requests,
 * with a count of requests and a switch that disconnects the credential.
 */
export function createFakeGitHub(world: ConformanceWorld): {
  openGitHub: (userId: number) => Promise<OpenedGitHubUserClient>;
  readCount: () => number;
  disconnect: () => void;
} {
  let reads = 0;
  let connected = true;
  const client: GitHubUserClient = {
    get: () => Promise.reject(new Error('Unexpected GitHub REST read.')),
    send: async (method, path, body, parse) => {
      reads += 1;
      await Promise.resolve();
      const variables =
        typeof body === 'object' && body !== null && 'variables' in body
          ? body.variables
          : null;
      const field = (name: string): unknown =>
        typeof variables === 'object' && variables !== null
          ? Reflect.get(variables, name)
          : undefined;
      if (method !== 'POST' || path !== '/graphql')
        throw new Error(`Unexpected GitHub request ${method} ${path}.`);
      const repository = `${String(field('owner'))}/${String(field('repo'))}`;
      const row = world.pullRequests.readable.find(
        (entry) =>
          entry.repository.toLowerCase() === repository.toLowerCase() &&
          entry.number === field('number'),
      );
      return parse(
        row
          ? pullRequestStatusBody(row.status)
          : {
              data: { repository: null },
              errors: [{ type: 'NOT_FOUND', path: ['repository'] }],
            },
      );
    },
  };
  return {
    openGitHub: () =>
      connected
        ? Promise.resolve({
            client,
            githubAccountId: 'conformance-github',
            credentialKey: 'conformance-github:1',
          })
        : Promise.reject(
            new GitHubCloudConnectionError('github-cloud-disconnected'),
          ),
    readCount: () => reads,
    disconnect: () => {
      connected = false;
    },
  };
}

/**
 * The cloud Feed port's Ledger over the conformance kit's in-memory Ledger,
 * so the web port's binding, actor, keys and refusals run against the Feed
 * contract without the mirror's tables.
 */
export function createFakeFeedLedger(): {
  readonly ledger: WebFeedLedger;
  writeCount(): number;
} {
  const memory = createConformanceFeedLedger();
  // Throws the refusals the cloud writer and its keyed store throw.
  const refused = <Result>(run: () => Result): Promise<Result> => {
    try {
      return Promise.resolve(run());
    } catch (error) {
      return Promise.reject(
        !(error instanceof ConformanceLedgerRefusal)
          ? error
          : // The keyed store refuses key reuse itself, before the writer.
            error.details.reason === 'IDEMPOTENCY_KEY_REUSED'
            ? refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE)
            : new CloudLedgerError(error.details),
      );
    }
  };
  return {
    ledger: {
      bind: (account, owner) =>
        Promise.resolve({
          account,
          owner,
          scope: {
            ledgerId: '00000000-0000-4000-8000-0000000fee00',
            authorityId: 'conformance-ledger',
            container: { kind: 'global', owner },
          },
          userActor: memory.user,
        }),
      registerChat: (_ledger, chat) =>
        Promise.resolve(memory.actor(chat.originKey)),
      add: (attempt, params) =>
        refused(() => memory.add(attempt.actor, params)),
      update: (attempt, params) =>
        refused(() => memory.update(attempt.actor, params)),
      search: (attempt, params) =>
        refused(() => memory.search(attempt.actor, params)),
    },
    writeCount: () => memory.writeCount(),
  };
}

/**
 * The managed delegation web core as the cloud port reaches it, in process
 * (CAN-6301): each `core.managedDelegation.*` call answers from `backend`,
 * the conformance suite's in-memory delegations, and a refusal comes back as
 * the operation's error payload, as the real handlers throw it. Spawn reads
 * its turn and call key from the session's binding, as the handler does.
 */
export function createFakeDelegationWebCore(
  backend: AgentManagedDelegationPort<unknown>,
): WebManagedDelegationPortDeps {
  const user: CurrentAccountUser = {
    id: 7,
    externalId: 'user-7',
    name: 'Ada',
    email: 'ada@example.com',
    emailVerified: true,
    image: null,
    role: 'DEVELOPER',
    status: 'ACTIVE',
    twoFactorEnabled: false,
    isAnonymous: false,
    inviteLimit: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
  };
  const call = { host: null };
  const answer = async (
    session: WebCoreSession,
    method: string,
    params: Record<string, unknown>,
  ): Promise<AgentDelegationResult<unknown>> => {
    const key = (): string => {
      const meta = params._meta;
      const value =
        typeof meta === 'object' && meta !== null && 'idempotencyKey' in meta
          ? meta.idempotencyKey
          : undefined;
      if (typeof value !== 'string') throw new Error('missing _meta');
      return value;
    };
    const delegationId = String(params.delegationId);
    switch (method) {
      case 'core.managedDelegation.spawn': {
        const binding =
          session.auth.kind === 'agent-chat'
            ? session.auth.delegationCall
            : undefined;
        if (binding === undefined) throw new Error('spawn without a binding');
        // Core takes the bare turn id, never the source key it reports.
        if (binding.parentTurnId.startsWith('conversation-turn:'))
          throw new Error('spawn bound to a source key, not a turn id');
        const fields = Object.fromEntries(
          Object.entries(params).filter(
            ([field]) =>
              field !== 'scope' && field !== 'chatId' && field !== '_meta',
          ),
        );
        const request = parseAgentDelegationSpawnRequest(fields);
        return request.ok
          ? backend.spawn(call, request.value, binding.callKey)
          : request;
      }
      case 'core.managedDelegation.get':
        return backend.inspect(call, delegationId);
      case 'core.managedDelegation.output.read':
        return backend.output(call, {
          delegationId,
          ...(typeof params.resultIndex === 'number'
            ? { resultIndex: params.resultIndex }
            : {}),
          ...(typeof params.offset === 'number'
            ? { offset: params.offset }
            : {}),
          ...(typeof params.limit === 'number' ? { limit: params.limit } : {}),
        });
      case 'core.managedDelegation.list': {
        const page = await backend.list(call, {
          ...(typeof params.underDelegationId === 'string'
            ? { underDelegationId: params.underDelegationId }
            : {}),
        });
        return page.ok
          ? {
              ok: true,
              value: {
                items: page.value.delegations,
                nextCursor: page.value.nextCursor ?? null,
              },
            }
          : page;
      }
      case 'core.managedDelegation.models.list':
        return backend.models(call);
      case 'core.managedDelegation.stop':
        return backend.stop(call, delegationId, key());
      case 'core.managedDelegation.message': {
        const request = parseMessageDelegateRequest({
          delegationId,
          operation: params.operation,
          ...(params.message === undefined ? {} : { message: params.message }),
          ...(params.ifBusy === undefined ? {} : { ifBusy: params.ifBusy }),
        });
        return request.ok
          ? backend.message(call, request.value, key())
          : request;
      }
      case 'core.managedDelegation.steering.request':
        return backend.requestSteering(
          call,
          { message: String(params.message) },
          key(),
        );
      default:
        throw new Error(`unexpected operation ${method}`);
    }
  };
  return {
    session: (host) =>
      Promise.resolve({
        auth: { kind: 'agent-chat', chatId: host.chat.chatId },
        brandId: host.brandId,
        principalId: `user:${user.externalId}`,
        user,
        request: new Request('http://web-core.internal/agent-actions'),
      }),
    call: async (session, method, params, result) => {
      const record =
        typeof params === 'object' && params !== null
          ? Object.fromEntries(Object.entries(params))
          : {};
      const answered = await answer(session, method, record);
      if (!answered.ok)
        throw new WebCoreError(
          managedDelegationErrorPayload(
            answered.error,
            method.endsWith('.get') ||
              method.endsWith('.list') ||
              method.endsWith('.read')
              ? 'query'
              : 'instruction',
          ),
        );
      return result.parse(answered.value);
    },
  };
}

/**
 * The hosted gateway reads over the conformance world (CAN-6315): the
 * owner's Personal organization has no gateway, each membership's gateway
 * reads as configured, and any other organization is not found, as the
 * hosted service answers.
 */
export function createFakeSettingsGateways(
  world: ConformanceWorld,
): WebSettingsGatewayReads {
  const personal = '11111111-1111-4111-8111-111111111111';
  const members = new Set(
    world.organizations.map((organization) => organization.organizationId),
  );
  return {
    readPersonal: (_userId, expected) =>
      expected !== undefined && expected !== personal
        ? Promise.reject(
            new TeamServiceError(409, 'Personal changed.', {
              code: 'stale_scope',
            }),
          )
        : Promise.resolve({
            organizationId: personal,
            gateway: null,
            useInCloudChats: true,
          }),
    readOrganization: (_userId, organizationId) =>
      members.has(organizationId)
        ? Promise.resolve({
            organizationId: '22222222-2222-4222-8222-222222222222',
            displayName: 'Team gateway',
            baseUrl: 'https://gateway.example',
            models: [],
            enabled: true,
            onlyThisGateway: false,
            promptCachePassthrough: true,
            revision: 'r1',
          })
        : Promise.reject(new TeamServiceError(404, 'Organization not found')),
  };
}
