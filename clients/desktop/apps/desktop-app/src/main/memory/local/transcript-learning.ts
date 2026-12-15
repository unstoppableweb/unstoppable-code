import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  getAllActiveSessionInfos,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import {
  isChatLearningFlagEnabled,
  onChatLearningFlagChanged,
} from '@canopy/core-runtime/node/memory/transcript-learning/gate';
import {
  createChatLearningCoordinator,
  type ChatLearningEvidenceOutcome,
  type ChatLearningFactsOutcome,
  type ChatLearningHostState,
  type ChatLearningResult,
} from '@canopy/core-runtime/node/memory/transcript-learning/learn';
import { createChatLearningWorkerRunner } from '@canopy/core-runtime/node/memory/transcript-learning/runner';
import { getStructuredHelperQueryErrorUsage } from '@canopy/desktop-shared/lib/structured-helper-query';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import {
  CHAT_EXTRACTION_SCHEMA,
  TRANSCRIPT_EXTRACTION_SYSTEM_PROMPT,
  groundedChatFacts,
  isChatExtraction,
} from '@canopy/memory-consolidation/transcript-extraction';
import { prepareInboxNote } from '@canopy/memory-store/store';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { subscribeCanopyCloudAccountChanges } from '../../lib/canopy-cloud-account-store';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
} from '../../lib/helper-observed-task';
import { getDataDir } from '../../lib/paths';
import { readPreferencesFile } from '../../lib/preferences-store';
import { broadcastLocalMemoryChanged } from './change-events';
import { requestLocalMemoryConsolidation } from './consolidation-scheduler';
import { resolveLocalMemoryRunModel } from './helper-model';
import { localMemoryStore } from './memory-store';
import { resolveLocalMemoryPolicy } from './policy';
import { resolveLocalMemoryScope } from './scope-resolver';
import { runLocalMemoryStructuredHelper } from './structured-helper';
import {
  chatLearningAccountId,
  chatLearningEnabled,
  desktopLearningStateStorage,
  onChatLearningDisabled,
} from './transcript-learning-recorder';
import { readLearningTranscript } from './transcript-learning-source';

export type { ChatLearningResult };

const runChatLearningWorker = createChatLearningWorkerRunner(() =>
  join(__dirname, 'local-memory-chat-learning-worker.js'),
);

/** Global idle is deliberately stricter than project idle for this initial rollout. */
export function chatsAreIdle(): boolean {
  return !getAllActiveSessionInfos().some(
    (session) => session.turnActive || session.pendingMessageCount > 0,
  );
}

function learningWorkspaceId(
  scope: LocalMemoryScopeRequest,
): string | undefined {
  return scope.scope === 'workspace' ? scope.workspaceId : undefined;
}

export function readChatLearningHostState(): ChatLearningHostState {
  const accountId = chatLearningAccountId();
  return {
    flagEnabled: isChatLearningFlagEnabled(),
    chatsIdle: chatsAreIdle(),
    accountBound: accountId !== undefined,
    accountId: accountId ?? null,
  };
}

export async function checkChatLearningModelOnHost(input: {
  readonly workspaceId?: string;
  readonly workOwner: WorkOwner;
}): Promise<boolean> {
  const run = await resolveLocalMemoryRunModel(
    await readPreferencesFile(),
    input.workspaceId,
    { workOwner: input.workOwner },
  );
  return !('refusal' in run);
}

export function watchLearningGuards(
  accountId: string | null,
  onAbort: () => void,
  signal?: AbortSignal,
  extraOnAccount?: () => boolean,
): () => void {
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const unsubChat = subscribeChatSessionActivity(() => {
    if (!chatsAreIdle()) onAbort();
  });
  const unsubPref = onChatLearningDisabled(onAbort);
  const unsubFlag = onChatLearningFlagChanged(() => {
    if (!isChatLearningFlagEnabled()) onAbort();
  });
  const unsubAcct = subscribeCanopyCloudAccountChanges(() => {
    if (chatLearningAccountId() !== accountId || extraOnAccount?.()) onAbort();
  });
  return (): void => {
    signal?.removeEventListener('abort', onAbort);
    unsubAcct();
    unsubChat();
    unsubPref();
    unsubFlag();
  };
}

export function isScopeBindingCurrent(
  scope: LocalMemoryScopeRequest,
  initial: {
    readonly dir: string;
    readonly signedInAccountId: string | null;
    readonly location?: 'device-local' | 'account-replica';
  },
): boolean {
  const cur = resolveLocalMemoryScope(scope);
  return (
    cur.dir === initial.dir &&
    cur.signedInAccountId === initial.signedInAccountId &&
    (!initial.location || cur.location === initial.location)
  );
}

export function watchScopeLearningGuards(
  scope: LocalMemoryScopeRequest,
  initial: {
    readonly dir: string;
    readonly signedInAccountId: string | null;
    readonly location?: 'device-local' | 'account-replica';
  },
  accountId: string | null,
  onAbort: () => void,
  signal?: AbortSignal,
): () => void {
  return watchLearningGuards(
    accountId,
    onAbort,
    signal,
    () => !isScopeBindingCurrent(scope, initial),
  );
}

function readyAccountId(signal: AbortSignal): string | null | undefined {
  if (!isChatLearningFlagEnabled() || !chatsAreIdle() || signal.aborted) {
    return undefined;
  }
  return chatLearningAccountId();
}

async function withHostLearningGuards<T>(
  signal: AbortSignal,
  expectedAccountId: string | null | undefined,
  denied: T,
  run: (
    accountId: string | null,
    runSignal: AbortSignal,
    syncAdmitted: () => boolean,
  ) => Promise<T>,
  extraAdmitted?: () => boolean,
): Promise<T> {
  const accountId = readyAccountId(signal);
  if (
    accountId === undefined ||
    (expectedAccountId !== undefined && accountId !== expectedAccountId) ||
    (extraAdmitted && !extraAdmitted())
  ) {
    return denied;
  }
  // Install cancellation fences before any async preference/model resolution so
  // opt-out, activity, flag-off, account switch, or scope-binding change during
  // admission aborts before provider dispatch.
  const controller = new AbortController();
  const runSignal = controller.signal;
  const stopGuards = watchLearningGuards(
    accountId,
    () => controller.abort(),
    signal,
  );
  const syncAdmitted = (): boolean =>
    !runSignal.aborted &&
    isChatLearningFlagEnabled() &&
    chatsAreIdle() &&
    chatLearningAccountId() === accountId &&
    (!extraAdmitted || extraAdmitted());
  try {
    return await run(accountId, runSignal, syncAdmitted);
  } finally {
    stopGuards();
  }
}

const UNAVAILABLE: ChatLearningEvidenceOutcome = { status: 'unavailable' };

export function extractChatLearningEvidenceOnHost(
  input: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly allowedUserMessageIds: string[];
  },
  signal: AbortSignal,
  expectedAccountId?: string | null,
  extraAdmitted?: () => boolean,
): Promise<ChatLearningEvidenceOutcome> {
  const { projectId, worktreeId, chatId, allowedUserMessageIds } = input;
  return withHostLearningGuards<ChatLearningEvidenceOutcome>(
    signal,
    expectedAccountId,
    UNAVAILABLE,
    async (accountId, runSignal, canRead) => {
      try {
        const { evidence, prompt } = await readLearningTranscript(
          {
            projectId,
            worktreeId,
            chatId,
            userMessageId: allowedUserMessageIds[0] ?? '',
            at: 0,
            accountId,
          },
          async (snapshot, previewSignal) => {
            const result = await runChatLearningWorker(
              { kind: 'extract', snapshot, allowed: allowedUserMessageIds },
              AbortSignal.any([previewSignal, runSignal]),
            );
            if (result.kind !== 'evidence') {
              throw new Error('Invalid learning evidence response');
            }
            return result;
          },
          canRead,
        );
        return canRead() ? { status: 'ok', evidence, prompt } : UNAVAILABLE;
      } catch (error) {
        return error instanceof Error &&
          error.message === `Unknown chat: ${chatId}`
          ? { status: 'unknown_chat' }
          : UNAVAILABLE;
      }
    },
    extraAdmitted,
  );
}

const CANCELLED: ChatLearningFactsOutcome = { status: 'cancelled' };
const SKIPPED_NO_BILLING: ChatLearningFactsOutcome = {
  status: 'skipped_no_billing',
};

export function extractChatLearningFactsOnHost(
  input: {
    readonly scope: LocalMemoryScopeRequest;
    readonly workOwner: WorkOwner;
    readonly auditContext: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    };
    readonly prompt: string;
  },
  signal: AbortSignal,
  expectedAccountId?: string | null,
  extraAdmitted?: () => boolean,
): Promise<ChatLearningFactsOutcome> {
  const { scope, workOwner, prompt } = input;
  const { projectId, worktreeId, chatId } = input.auditContext;
  return withHostLearningGuards<ChatLearningFactsOutcome>(
    signal,
    expectedAccountId,
    CANCELLED,
    async (_accountId, runSignal, syncAdmitted) => {
      const stillAdmitted = async (): Promise<boolean> =>
        syncAdmitted() && (await chatLearningEnabled()) && syncAdmitted();
      const workspaceId = learningWorkspaceId(scope);
      const prefs = await readPreferencesFile();
      if (
        !syncAdmitted() ||
        !prefs.localMemoryEnabled ||
        !prefs.localMemoryLearnFromChats
      ) {
        return CANCELLED;
      }
      const run = await resolveLocalMemoryRunModel(prefs, workspaceId, {
        workOwner,
      });
      if ('refusal' in run) {
        return runSignal.aborted ? CANCELLED : SKIPPED_NO_BILLING;
      }
      if (!(await stillAdmitted())) return CANCELLED;

      const taskKey = `helper:local-memory-chat-extraction:${randomUUID()}`;
      const label = 'Learn from chats';
      const noValidResult = 'Chat learning returned no valid structured result';
      const { helperModel } = run;
      const finish = (
        status: 'success' | 'failure' | 'cancelled',
        error?: string,
        usage?: Parameters<typeof finalizeObservedHelperTask>[3],
      ): void => finalizeObservedHelperTask(taskKey, status, error, usage);
      startObservedHelperTask({
        taskKey,
        eventType: 'local_memory_consolidation',
        label,
        model: helperModel.model,
        modelConfig: helperModel.modelConfig,
        auditContext: { projectId, worktreeId },
        chatId,
      });
      try {
        const generation = await runLocalMemoryStructuredHelper({
          taskKey,
          kind: 'local-memory-consolidation',
          label,
          scopeDir: resolveLocalMemoryScope(scope).dir,
          workspaceId,
          workOwner,
          helperModel,
          systemPrompt: TRANSCRIPT_EXTRACTION_SYSTEM_PROMPT,
          userMessage: prompt,
          schema: CHAT_EXTRACTION_SCHEMA,
          isResult: isChatExtraction,
          signal: runSignal,
          preserveModelSelection: true,
        });
        if (!(await stillAdmitted())) {
          finish('failure', 'Chat learning cancelled', generation.usage);
          return CANCELLED;
        }
        if (generation.value === null) {
          finish('failure', noValidResult, generation.usage);
          return { status: 'failed', message: noValidResult };
        }
        finish('success', undefined, generation.usage);
        return { status: 'ok', extraction: generation.value };
      } catch (error) {
        if (isHelperNoBillingSourceError(error)) {
          finish('cancelled', error.message);
          return SKIPPED_NO_BILLING;
        }
        finish(
          'failure',
          error instanceof Error ? error.message : String(error),
          getStructuredHelperQueryErrorUsage(error),
        );
        return runSignal.aborted
          ? CANCELLED
          : {
              status: 'failed',
              message: 'Chat learning structured helper failed.',
            };
      }
    },
    extraAdmitted,
  );
}

let desktopCoordinator: ReturnType<
  typeof createChatLearningCoordinator
> | null = null;

function getDesktopCoordinator(): ReturnType<
  typeof createChatLearningCoordinator
> {
  return (desktopCoordinator ??= createChatLearningCoordinator({
    get budgetDataRoot(): string {
      return getDataDir();
    },
    storage: desktopLearningStateStorage,
    resolveScopeBinding: resolveLocalMemoryScope,
    readHostState: readChatLearningHostState,
    isLearningPreferenceEnabled: chatLearningEnabled,
    resolveLocalMemoryPolicy,
    checkModel: checkChatLearningModelOnHost,
    extractEvidence: extractChatLearningEvidenceOnHost,
    extractFacts: extractChatLearningFactsOnHost,
    renderNotes: ({ evidence, extraction, source, origin }, signal) =>
      groundedChatFacts(extraction, evidence).flatMap((text) => {
        if (signal.aborted) throw new Error('Chat learning deadline exceeded');
        const note = prepareInboxNote({
          text,
          source,
          ...(origin ? { origin } : {}),
        });
        return note ? [note] : [];
      }),
    savePreparedNote: (s, n, m) => localMemoryStore.savePreparedNote(s, n, m),
    seedUsage: (s, k) => localMemoryStore.seedUsage(s, k),
    onNotesPublished: async (scope) => {
      broadcastLocalMemoryChanged(scope);
      await requestLocalMemoryConsolidation(scope);
    },
    isSyncReady: () => isChatLearningFlagEnabled() && chatsAreIdle(),
    subscribeAbort: ({ scope, initialBinding, initialAccountId }, abort) =>
      watchScopeLearningGuards(scope, initialBinding, initialAccountId, abort),
  }));
}

/** In-process desktop fallback for account replicas and non-daemon runs. */
export function learnFromChats(
  scope: LocalMemoryScopeRequest,
  signal?: AbortSignal,
): Promise<ChatLearningResult> {
  return getDesktopCoordinator().learn(scope, signal);
}
