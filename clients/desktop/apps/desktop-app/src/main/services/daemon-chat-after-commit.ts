import { isUnsupportedSummaryWorkspace } from '@canopy/core-runtime/node/summary';
import {
  forgetPresentationChat,
  presentationChatIdsOfScope,
  presentationChatKey,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import type {
  ChatRuntimeState,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { browserHandoffs } from '../browser/browser-handoffs';
import {
  registerDaemonChatCommitStep,
  type DaemonChatCommitStep,
  type DaemonChatScope,
} from '../canopy-runtime/daemon-chat-commits';
import { syncWorktreeChatBadgesFromWrite } from '../lib/chat-badge-sync';
import {
  readCommittedChatMetadata,
  readCommittedChatStatus,
  type CommittedChatScope,
} from '../lib/committed-chat-scope';
import { sharedChatIndexReads } from '../lib/shared-chat-index-reads';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  recordDaemonChatActivity,
  recordDaemonChatScopeStatus,
} from './daemon-chat-scope-status';
import { createDaemonChatStatusChanges } from './daemon-chat-status-changes';
import {
  createDaemonChatScopeProjector,
  defaultRetryDelayMs,
  logsFailure,
  type DaemonChatScopeProjection,
  type DaemonChatScopeProjector,
} from './daemon-chat-scope-projector';
import { createForeignChatActivityFollower } from './foreign-chat-activity-follower';
import {
  getPipelineRunChatLinks,
  type PipelineRunChatLinksService,
} from './pipeline-run-chat-links';

type ReadScope = (scope: {
  projectId: string;
  worktreeId: string;
}) => Promise<CommittedChatScope | null>;

export interface DaemonChatTurnFollowUps {
  scheduleSummary(projectId: string, worktreeId: string): Promise<void>;
  noteReviewActivity(projectId: string, worktreeId: string): Promise<void>;
}

export interface DaemonChatAfterCommitOptions {
  readonly nudgeWorkEntries: (projectId: string) => void;
  readonly onScopeRead?: (
    scope: DaemonChatScope,
    state: CommittedChatScope,
  ) => void;
  readonly readScope?: ReadScope;
  readonly pipelineRunLinks?: () => Pick<
    PipelineRunChatLinksService,
    'noteChatsMaterialized'
  >;
  readonly turnFollowUps?: DaemonChatTurnFollowUps;
  readonly minIntervalMs?: number;
  readonly quietIntervalMs?: number;
  readonly retryDelayMs?: (failures: number) => number;
  readonly warn?: (message: string, error: unknown) => void;
  readonly startedPauseMs?: number;
}

const STARTED_PAUSE_MS = 25;

function scopeProjections({
  nudgeWorkEntries,
  onScopeRead,
}: DaemonChatAfterCommitOptions): readonly DaemonChatScopeProjection[] {
  return [
    ...(onScopeRead
      ? [{ name: 'chats marked to archive', project: onScopeRead }]
      : []),
    {
      name: 'sidebar badges',
      project: ({ workspaceId, worktreeId }, { tabsFile }) =>
        syncWorktreeChatBadgesFromWrite(workspaceId, worktreeId, tabsFile),
    },
    {
      name: 'worktree status',
      project: ({ workspaceId, worktreeId }, state): void =>
        recordDaemonChatScopeStatus(workspaceId, worktreeId, state),
    },
    {
      name: 'Cowork rows',
      project: ({ workspaceId }): void => nudgeWorkEntries(workspaceId),
    },
  ];
}

function createScopeProjectionStep(
  projector: DaemonChatScopeProjector,
  pauseMs: number,
): DaemonChatCommitStep {
  const changes = createDaemonChatStatusChanges();
  let startPass: Promise<void> = Promise.resolve();

  return {
    name: 'chat status',
    onCommit: (commit): void => {
      const change = changes.weigh(commit);
      if (change === 'changed') return projector.changed(commit);
      if (change === 'unclear') projector.mayHaveChanged(commit);
      for (const patched of commit.event.changes)
        if (patched.type === 'runtime.patched')
          recordDaemonChatActivity(
            commit.workspaceId,
            commit.worktreeId,
            patched.runtime.lastActivityAt ?? 0,
          );
    },
    onCatchUp: (scope): Promise<void> | void => {
      changes.forget(scope);
      if (scope.reason === 'missed') return projector.changed(scope);
      if (scope.reason === 'reconnected') return projector.project(scope);
      startPass = startPass.then(async () => {
        await projector.project(scope);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, pauseMs).unref?.();
        });
      });
    },
  };
}

function withCatchUpRetries(
  step: DaemonChatCommitStep,
  options: Pick<DaemonChatAfterCommitOptions, 'retryDelayMs' | 'warn'>,
): { readonly step: DaemonChatCommitStep; readonly stop: () => void } {
  const retryDelayMs = options.retryDelayMs ?? defaultRetryDelayMs;
  const warn = options.warn ?? logMainProcessWarn;
  const pending = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout>; failures: number }
  >();
  let stopped = false;
  const onCatchUp = step.onCatchUp?.bind(step);
  if (!onCatchUp) return { step, stop: () => undefined };

  const stop = (): void => {
    stopped = true;
    for (const { timer } of Array.from(pending.values())) clearTimeout(timer);
    pending.clear();
  };
  return {
    stop,
    step: {
      ...step,
      onCatchUp: async (scope): Promise<void> => {
        const key = JSON.stringify([scope.workspaceId, scope.worktreeId]);
        clearTimeout(pending.get(key)?.timer);
        const entry: {
          timer?: ReturnType<typeof setTimeout>;
          failures: number;
        } = { failures: 0 };
        pending.set(key, entry);
        const run = async (): Promise<void> => {
          try {
            await onCatchUp(scope);
            if (pending.get(key) === entry) pending.delete(key);
          } catch (error) {
            entry.failures += 1;
            if (logsFailure(entry.failures))
              warn(
                `[daemon-chat-commits] The ${step.name} step could not catch up; it runs again`,
                error,
              );
            if (stopped || pending.get(key) !== entry) return;
            entry.timer = setTimeout(
              () => void run(),
              retryDelayMs(entry.failures),
            );
            entry.timer.unref?.();
          }
        };
        await run();
      },
    },
  };
}

function createPipelineRunLinksStep(
  links: NonNullable<DaemonChatAfterCommitOptions['pipelineRunLinks']>,
): DaemonChatCommitStep {
  return {
    name: 'workflow run chat links',
    onCommit: ({ workspaceId, worktreeId, chatIds }): void =>
      links().noteChatsMaterialized(
        { projectId: workspaceId, worktreeId },
        { changedTabIds: chatIds, removedTabIds: [] },
      ),
    onCatchUp: ({ workspaceId, worktreeId }): void =>
      links().noteChatsMaterialized(
        { projectId: workspaceId, worktreeId },
        undefined,
      ),
  };
}

function releaseClosedChat(
  { workspaceId, worktreeId }: DaemonChatScope,
  chatId: string,
): void {
  const origin = { projectId: workspaceId, worktreeId, chatTabId: chatId };
  try {
    browserHandoffs.releaseOrigin(origin);
  } finally {
    forgetPresentationChat(presentationChatKey(origin));
  }
}

function forEachChat(
  chatIds: readonly string[],
  work: (chatId: string) => void,
): void {
  let failure: { readonly error: unknown } | undefined;
  for (const chatId of chatIds)
    try {
      work(chatId);
    } catch (error) {
      failure ??= { error };
    }
  if (failure) throw failure.error;
}

function createClosedChatStep(readScope: ReadScope): DaemonChatCommitStep {
  return {
    name: 'closed chat cleanup',
    onCommit: (commit): void =>
      forEachChat(
        commit.event.changes.flatMap((change) =>
          change.type === 'tab.removed' ? [change.tabId] : [],
        ),
        (chatId) => releaseClosedChat(commit, chatId),
      ),
    onCatchUp: async (scope): Promise<void> => {
      const { workspaceId: projectId, worktreeId } = scope;
      const chatIds = new Set([
        ...browserHandoffs.originChatIds(projectId, worktreeId),
        ...presentationChatIdsOfScope(projectId, worktreeId),
      ]);
      if (chatIds.size === 0) return;
      const state = await readScope({ projectId, worktreeId });
      if (!state) return;
      state.tabsFile.tabs.forEach(({ id }) => chatIds.delete(id));
      forEachChat(Array.from(chatIds), (chatId) =>
        releaseClosedChat(scope, chatId),
      );
    },
  };
}

function isPersonsMessage(message: PersistedChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.userMessageSource === 'human' &&
    message.agentSent === undefined &&
    message.watcherFired === undefined &&
    message.scopedCaller === undefined
  );
}

const BROWSER_HANDOFF_REPLIES_STEP: DaemonChatCommitStep = {
  name: 'browser handoff replies',
  onCommit: ({ workspaceId, worktreeId, event }): void => {
    for (const change of event.changes) {
      if (
        change.type !== 'message.upserted' &&
        change.type !== 'messages.replaced'
      )
        continue;
      const messages =
        change.type === 'message.upserted' ? [change.message] : change.messages;
      for (const message of messages)
        if (isPersonsMessage(message))
          browserHandoffs.releaseAnswered(
            {
              projectId: workspaceId,
              worktreeId,
              chatTabId: change.chatId,
            },
            message.timestamp,
          );
    }
  },
};

const TURN_FOLLOW_UPS: DaemonChatTurnFollowUps = {
  scheduleSummary: async (projectId, worktreeId) =>
    (
      await import('../lib/worktree-summary-scheduler')
    ).scheduleSummaryGeneration(projectId, worktreeId, () => null),
  noteReviewActivity: async (projectId, worktreeId) =>
    (
      await import('../canopy-runtime/core-review-scheduler')
    ).noteWorktreeActivityForCodeReview(projectId, worktreeId, () => null),
};

const RUNNING_TURN: ReadonlySet<ChatRuntimeState['status']> = new Set([
  'streaming',
  'awaiting_input',
  'completing',
] as const);

const ENDED_TURN: ReadonlySet<ChatRuntimeState['status']> = new Set([
  'completed',
  'failed',
  'cancelled',
  'queued',
] as const);

function createTurnFollowUpStep(
  followUps: DaemonChatTurnFollowUps,
): DaemonChatCommitStep {
  const running = new Map<string, Set<string>>();
  const keyOf = ({ workspaceId, worktreeId }: DaemonChatScope): string =>
    JSON.stringify([workspaceId, worktreeId]);

  return {
    name: 'turn follow-ups',
    onCommit: async (commit): Promise<void> => {
      const { workspaceId, worktreeId } = commit;
      if (isUnsupportedSummaryWorkspace(workspaceId)) return;
      const key = keyOf(commit);
      const chats = running.get(key) ?? new Set<string>();
      let ended = false;
      for (const change of commit.event.changes)
        if (change.type === 'tab.removed') chats.delete(change.tabId);
        else if (change.type === 'runtime.patched') {
          const { status } = change.runtime;
          if (RUNNING_TURN.has(status)) chats.add(change.chatId);
          else if (status !== 'starting' && chats.delete(change.chatId))
            ended ||= ENDED_TURN.has(status);
        }
      if (chats.size > 0) running.set(key, chats);
      else running.delete(key);
      if (!ended) return;
      await Promise.all([
        followUps.scheduleSummary(workspaceId, worktreeId),
        ...(isCoworkWorkspace(workspaceId)
          ? []
          : [followUps.noteReviewActivity(workspaceId, worktreeId)]),
      ]);
    },
    onCatchUp: (scope): void => {
      if (scope.reason === 'reconnected') running.delete(keyOf(scope));
    },
  };
}

export function createDaemonChatAfterCommitSteps(
  options: DaemonChatAfterCommitOptions,
): {
  readonly steps: readonly DaemonChatCommitStep[];
  readonly stop: () => void;
} {
  const { readScope } = options;
  const projector = createDaemonChatScopeProjector({
    projections: scopeProjections(options),
    readScope:
      readScope ??
      ((scope): ReturnType<typeof readCommittedChatStatus> =>
        readCommittedChatStatus(scope, sharedChatIndexReads.read)),
    ...(options.minIntervalMs === undefined
      ? {}
      : { minIntervalMs: options.minIntervalMs }),
    ...(options.quietIntervalMs === undefined
      ? {}
      : { quietIntervalMs: options.quietIntervalMs }),
    ...(options.retryDelayMs ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.warn ? { warn: options.warn } : {}),
  });
  const activity = withCatchUpRetries(
    createForeignChatActivityFollower({ ...(readScope ? { readScope } : {}) }),
    options,
  );
  const closedChats = withCatchUpRetries(
    createClosedChatStep(readScope ?? readCommittedChatMetadata),
    options,
  );
  return {
    steps: [
      createScopeProjectionStep(
        projector,
        options.startedPauseMs ?? STARTED_PAUSE_MS,
      ),
      createPipelineRunLinksStep(
        options.pipelineRunLinks ?? getPipelineRunChatLinks,
      ),
      activity.step,
      closedChats.step,
      BROWSER_HANDOFF_REPLIES_STEP,
      createTurnFollowUpStep(options.turnFollowUps ?? TURN_FOLLOW_UPS),
    ],
    stop: (): void => {
      projector.stop();
      activity.stop();
      closedChats.stop();
    },
  };
}

export function registerDaemonChatAfterCommitSteps(
  options: DaemonChatAfterCommitOptions,
  register: (
    step: DaemonChatCommitStep,
  ) => () => void = registerDaemonChatCommitStep,
): () => void {
  const created = createDaemonChatAfterCommitSteps(options);
  const removals: Array<() => void> = [];
  const remove = (): void => {
    removals.forEach((removeStep) => removeStep());
    created.stop();
  };
  try {
    for (const step of created.steps) removals.push(register(step));
  } catch (error) {
    remove();
    throw error;
  }
  return remove;
}
