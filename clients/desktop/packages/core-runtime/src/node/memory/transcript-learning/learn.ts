import { join } from 'node:path';
import { z } from 'zod';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  LocalMemoryPolicy,
  LocalMemoryScopeRequest,
} from '../tools-handlers';
import { resolveChatLearningPolicy } from './policy';
import type {
  ChatLearningEvidenceEntry,
  ChatLearningExtraction,
  ChatLearningNoteOrigin,
  ChatLearningPreparedNote,
} from './protocol';
import {
  CHAT_LEARNING_INTERVAL_MS,
  CHAT_LEARNING_RETENTION_MS,
  readLearningJson,
  readLearningState,
  updateLearningState,
  type LearningChatRef,
  type LearningState,
  type LearningStateStoragePort,
  type LearningTurn,
} from './state';

export const CHAT_LEARNING_DAILY_CAP_USD = 1;

export const LearningBudgetSchema = z.object({
  version: z.literal(1),
  day: z.string(),
  spentUsd: z.number().finite().nonnegative(),
});

const BUDGET_FILE = 'budget.json';
const SKIPPED: ChatLearningResult = { status: 'skipped', notes: 0 };

/** Reserve the entire daily allowance before dispatch. Unknown/error usage stays spent. */
export async function reserveLearningBudget(
  dir: string,
  now: number,
  storage: LearningStateStoragePort,
): Promise<boolean> {
  return storage.withMemoryWriteLock(dir, async () => {
    const day = new Date(now).toISOString().slice(0, 10);
    const value = await readLearningJson(dir, BUDGET_FILE, storage);
    const previous =
      value === undefined ? undefined : LearningBudgetSchema.parse(value);
    if (
      previous &&
      previous.day >= day &&
      previous.spentUsd >= CHAT_LEARNING_DAILY_CAP_USD
    ) {
      return false;
    }
    // One bounded extraction a day across all scopes. Do not refund unknown usage.
    await storage.writeMemoryFileAtomically(
      dir,
      join(dir, BUDGET_FILE),
      JSON.stringify({
        version: 1,
        day,
        spentUsd: CHAT_LEARNING_DAILY_CAP_USD,
      }),
    );
    return true;
  });
}

export type ChatLearningTargetScope =
  | { readonly scope: 'user' }
  | { readonly scope: 'workspace'; readonly workspaceId: string };

export interface ChatLearningResult {
  status: 'learned' | 'skipped';
  notes: number;
}

export interface ChatLearningHostState {
  readonly flagEnabled: boolean;
  readonly chatsIdle: boolean;
  readonly accountBound: boolean;
  readonly accountId: string | null;
}

export type ChatLearningEvidenceOutcome =
  | {
      readonly status: 'ok';
      readonly evidence: ChatLearningEvidenceEntry[];
      readonly prompt: string;
    }
  | { readonly status: 'unknown_chat' }
  | { readonly status: 'unavailable' };

export type ChatLearningFactsOutcome =
  | {
      readonly status: 'ok';
      readonly extraction: ChatLearningExtraction;
    }
  | { readonly status: 'skipped_no_billing' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly message: string };

export interface ChatLearningScopeBinding {
  readonly dir: string;
  readonly signedInAccountId: string | null;
}

export interface ChatLearningPorts {
  readonly budgetDataRoot: string;
  readonly storage: LearningStateStoragePort;
  readonly resolveScopeBinding: (
    scope: ChatLearningTargetScope,
  ) => ChatLearningScopeBinding;
  readonly readHostState: (
    signal: AbortSignal,
  ) => Promise<ChatLearningHostState> | ChatLearningHostState;
  readonly isLearningPreferenceEnabled: () => Promise<boolean>;
  readonly resolveLocalMemoryPolicy: (options: {
    projectId: string;
    worktreeId: string;
  }) => Promise<LocalMemoryPolicy>;
  readonly checkModel: (
    input: {
      readonly workspaceId?: string;
      readonly workOwner: WorkOwner;
    },
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly extractEvidence: (
    input: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly allowedUserMessageIds: string[];
    },
    signal: AbortSignal,
  ) => Promise<ChatLearningEvidenceOutcome>;
  readonly extractFacts: (
    input: {
      readonly scope: ChatLearningTargetScope;
      readonly scopeDir: string;
      readonly workOwner: WorkOwner;
      readonly auditContext: {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
      };
      readonly prompt: string;
    },
    signal: AbortSignal,
  ) => Promise<ChatLearningFactsOutcome>;
  readonly renderNotes: (
    input: {
      readonly evidence: readonly ChatLearningEvidenceEntry[];
      readonly extraction: ChatLearningExtraction;
      readonly source: { readonly provider: string; readonly chatId: string };
      readonly origin?: ChatLearningNoteOrigin;
    },
    signal: AbortSignal,
  ) =>
    | Promise<readonly ChatLearningPreparedNote[]>
    | readonly ChatLearningPreparedNote[];
  readonly savePreparedNote: (
    scope: ChatLearningTargetScope,
    note: ChatLearningPreparedNote,
    maySave: () => Promise<boolean>,
  ) => Promise<string | null>;
  readonly seedUsage: (
    scope: ChatLearningTargetScope,
    fileKey: string,
  ) => Promise<void>;
  readonly onNotesPublished?: (
    scope: ChatLearningTargetScope,
    notes: number,
  ) => Promise<void> | void;
  /** Optional host subscriptions that abort the active run on activity/opt-out/account change. */
  readonly subscribeAbort?: (
    input: {
      readonly scope: ChatLearningTargetScope;
      readonly initialBinding: ChatLearningScopeBinding;
      readonly initialAccountId: string | null;
    },
    abort: () => void,
  ) => () => void;
  /** Optional synchronous fast-path check used between awaits. */
  readonly isSyncReady?: () => boolean;
  readonly now?: () => number;
}

function sameChat(left: LearningChatRef, right: LearningChatRef): boolean {
  return (
    left.chatId === right.chatId &&
    left.projectId === right.projectId &&
    left.worktreeId === right.worktreeId
  );
}

export interface ChatLearningCoordinator {
  learn(
    scope: LocalMemoryScopeRequest,
    signal?: AbortSignal,
  ): Promise<ChatLearningResult>;
}

/**
 * Core-owned two-stage transcript learning coordinator (CAN-9910 M2c).
 * Serializes active runs per coordinator instance, enforces gate/policy/account
 * fences, interval/daily admission budget under the cross-process write lock,
 * at-most-once turn checkpointing, and grounded note publication.
 */
export function createChatLearningCoordinator(
  ports: ChatLearningPorts,
): ChatLearningCoordinator {
  const active = new Set<string>();
  const {
    storage,
    resolveScopeBinding,
    readHostState,
    isLearningPreferenceEnabled,
    resolveLocalMemoryPolicy,
    checkModel,
    extractEvidence,
    extractFacts,
    renderNotes,
    savePreparedNote,
    seedUsage,
    onNotesPublished,
    subscribeAbort,
    isSyncReady,
  } = ports;
  const now = ports.now ?? Date.now;
  const coolingDown = (lastAttemptAt?: number): boolean =>
    lastAttemptAt !== undefined &&
    now() - lastAttemptAt < CHAT_LEARNING_INTERVAL_MS;

  const isReady = (): boolean => !isSyncReady || isSyncReady();

  return {
    async learn(
      scope: LocalMemoryScopeRequest,
      signal?: AbortSignal,
    ): Promise<ChatLearningResult> {
      if (
        scope.scope === 'bot' ||
        signal?.aborted ||
        active.size > 0 ||
        !isReady()
      ) {
        return SKIPPED;
      }

      const controller = new AbortController();
      const runSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;

      let lastHostState: ChatLearningHostState | null = null;
      const readState = async (): Promise<ChatLearningHostState | null> => {
        try {
          const s = await readHostState(runSignal);
          lastHostState = s;
          return s;
        } catch {
          return null;
        }
      };

      const initialState = await readState();
      if (
        !initialState ||
        !initialState.flagEnabled ||
        !initialState.chatsIdle ||
        !initialState.accountBound ||
        runSignal.aborted ||
        active.size > 0
      ) {
        return SKIPPED;
      }

      const initialAccountId = initialState.accountId;
      const initialBinding = resolveScopeBinding(scope);
      const key = initialBinding.dir;
      active.add(key);

      const unsubscribeHost = subscribeAbort
        ? subscribeAbort({ scope, initialBinding, initialAccountId }, () =>
            controller.abort(),
          )
        : (): void => {};

      const hostAccountOk = (
        state: ChatLearningHostState | null,
        accountId: string | null,
      ): state is ChatLearningHostState =>
        state !== null && state.accountBound && state.accountId === accountId;

      const sameBinding = (
        left: ChatLearningScopeBinding,
        right: ChatLearningScopeBinding,
      ): boolean =>
        left.dir === right.dir &&
        left.signedInAccountId === right.signedInAccountId;

      const sourceStillBound = (
        hostState: ChatLearningHostState | null = lastHostState,
      ): boolean =>
        hostAccountOk(hostState, initialAccountId) &&
        sameBinding(resolveScopeBinding(scope), initialBinding);

      const canReadSync = (): boolean =>
        !runSignal.aborted &&
        isReady() &&
        lastHostState !== null &&
        lastHostState.flagEnabled &&
        lastHostState.chatsIdle &&
        sourceStillBound(lastHostState);

      const mayContinue = async (): Promise<boolean> => {
        if (runSignal.aborted || !isReady()) return false;
        const hostState = await readState();
        return (
          hostState !== null &&
          !runSignal.aborted &&
          hostState.flagEnabled &&
          hostState.chatsIdle &&
          sourceStillBound(hostState) &&
          (await isLearningPreferenceEnabled()) &&
          !runSignal.aborted &&
          sourceStillBound(lastHostState)
        );
      };

      const turnStillAllowed = async (turn: LearningTurn): Promise<boolean> => {
        const before = resolveScopeBinding(scope);
        const beforeState = await readState();
        const { accountId } = turn;
        if (
          turn.accountBindingVersion !== 1 ||
          !hostAccountOk(beforeState, accountId) ||
          accountId !== initialAccountId ||
          (before.signedInAccountId !== null &&
            before.signedInAccountId !== accountId)
        ) {
          return false;
        }
        const policy = await resolveChatLearningPolicy(
          turn,
          resolveLocalMemoryPolicy,
        );
        const after = resolveScopeBinding(scope);
        const afterState = await readState();
        if (
          !sameBinding(after, before) ||
          !hostAccountOk(afterState, accountId)
        ) {
          return false;
        }
        return scope.scope === 'user'
          ? policy.kind === 'unscoped' && turn.owner === undefined
          : policy.kind === 'scoped' &&
              policy.workspaceId === scope.workspaceId &&
              JSON.stringify(policy.owner) === JSON.stringify(turn.owner);
      };

      const mutateState = (
        update: (state: LearningState) => void,
      ): Promise<void> => updateLearningState(key, update, storage);

      const allTurnsAllowed = async (
        turns: readonly LearningTurn[],
      ): Promise<boolean> => {
        for (const turn of turns) {
          if (!(await turnStillAllowed(turn))) return false;
        }
        return true;
      };

      const readLearningEvidence = async (
        eligible: LearningTurn[],
        after?: LearningChatRef,
      ): Promise<{
        first: LearningTurn;
        turns: LearningTurn[];
        evidence: ChatLearningEvidenceEntry[];
        prompt: string;
      } | null> => {
        const seen = new Set<string>();
        const candidates = eligible.filter((turn) => {
          const id = JSON.stringify([
            turn.projectId,
            turn.worktreeId,
            turn.chatId,
          ]);
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        // A removed/expired cursor starts at the first remaining candidate.
        // Turn insertion order stays intact, so the 200-turn cap drops oldest IDs.
        const start = after
          ? candidates.findIndex((turn) => sameChat(turn, after)) + 1
          : 0;
        let lastConsidered: LearningChatRef | undefined;
        try {
          for (
            let offset = 0;
            offset < Math.min(10, candidates.length);
            offset += 1
          ) {
            const first = candidates[(start + offset) % candidates.length];
            if (!first || !(await mayContinue())) return null;
            const turns = eligible.filter((turn) => sameChat(turn, first));
            if (!(await allTurnsAllowed(turns)) || !canReadSync()) return null;
            lastConsidered = {
              projectId: first.projectId,
              worktreeId: first.worktreeId,
              chatId: first.chatId,
            };
            const outcome = await extractEvidence(
              {
                ...lastConsidered,
                allowedUserMessageIds: turns.map((turn) => turn.userMessageId),
              },
              runSignal,
            );
            if (outcome.status === 'ok' && outcome.evidence.length > 0) {
              return { first, turns, ...outcome };
            }
            if (outcome.status === 'unknown_chat') {
              await mutateState((state) => {
                state.turns = state.turns.filter(
                  (turn) => !sameChat(turn, first),
                );
              });
            }
          }
          return null;
        } finally {
          const cursor = lastConsidered;
          if (cursor && canReadSync()) {
            await mutateState((state) => {
              if (canReadSync()) state.lastConsideredChat = cursor;
            });
          }
        }
      };

      try {
        if (!(await mayContinue())) return SKIPPED;
        const state = await readLearningState(key, storage);
        if (coolingDown(state.lastAttemptAt)) return SKIPPED;
        const eligible: LearningTurn[] = [];
        for (const turn of state.turns) {
          if (!(await mayContinue())) return SKIPPED;
          if (
            now() - turn.at <= CHAT_LEARNING_RETENTION_MS &&
            (await turnStillAllowed(turn))
          ) {
            eligible.push(turn);
          }
        }
        const oldest = eligible[0];
        if (!oldest) return SKIPPED;

        const workOwner: WorkOwner = oldest.owner
          ? {
              kind: 'organization',
              organizationId: oldest.owner.organizationId,
            }
          : { kind: 'personal' };
        const workspaceId =
          scope.scope === 'workspace' ? scope.workspaceId : undefined;

        const modelAdmitted = await checkModel(
          {
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            workOwner,
          },
          runSignal,
        );
        if (!modelAdmitted || !(await mayContinue())) return SKIPPED;

        const selected = await readLearningEvidence(
          eligible,
          state.lastConsideredChat,
        );
        if (!selected || !(await mayContinue())) return SKIPPED;
        const { first, turns, evidence, prompt } = selected;

        // Ownership/policy can change while reading the pinned transcript prefix.
        if (!(await allTurnsAllowed(turns))) return SKIPPED;

        // Persist the interval and global spending reservation BEFORE model dispatch.
        let claimed = false;
        await mutateState((latest) => {
          if (coolingDown(latest.lastAttemptAt)) return;
          latest.lastAttemptAt = now();
          claimed = true;
        });
        if (
          !claimed ||
          !(await reserveLearningBudget(
            join(ports.budgetDataRoot, 'memory-learning-budget'),
            now(),
            storage,
          )) ||
          !(await mayContinue())
        ) {
          return SKIPPED;
        }

        const { projectId, worktreeId, chatId } = first;
        const factsOutcome = await extractFacts(
          {
            scope,
            scopeDir: key,
            workOwner,
            auditContext: { projectId, worktreeId, chatId },
            prompt,
          },
          runSignal,
        );
        if (factsOutcome.status === 'failed') {
          throw new Error(factsOutcome.message);
        }
        if (factsOutcome.status !== 'ok') return SKIPPED;

        if (!(await mayContinue()) || !(await allTurnsAllowed(turns))) {
          return SKIPPED;
        }

        const renderedNotes = await renderNotes(
          {
            evidence,
            extraction: factsOutcome.extraction,
            source: { provider: 'chat-extraction', chatId },
            ...(first.owner ? { origin: first.owner } : {}),
          },
          runSignal,
        );

        // At-most-once publication: crash after this checkpoint may lose a derived
        // note, but must never reintroduce a note the user deleted or corrected.
        const ids = new Set(evidence.map((entry) => entry.turnId));
        await mutateState((latest) => {
          latest.turns = latest.turns.filter(
            (turn) => !sameChat(turn, first) || !ids.has(turn.userMessageId),
          );
        });

        const canPersist = async (): Promise<boolean> =>
          (await mayContinue()) &&
          (await turnStillAllowed(first)) &&
          canReadSync();
        let notes = 0;
        for (const note of renderedNotes) {
          if (!(await canPersist())) break;
          const fileKey = await savePreparedNote(scope, note, canPersist);
          if (fileKey) {
            notes += 1;
            if (canReadSync()) await seedUsage(scope, fileKey);
          }
        }

        if (notes > 0 && canReadSync()) {
          await onNotesPublished?.(scope, notes);
        }
        return { status: 'learned', notes };
      } finally {
        unsubscribeHost();
        active.delete(key);
      }
    },
  };
}
