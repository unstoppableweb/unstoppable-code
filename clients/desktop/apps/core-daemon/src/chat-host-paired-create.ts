import { createHash, randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { buildHandoffSummaryInputFromTranscript } from '@canopy/core-runtime/node/chat/handoff-summary';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type CanopyInstructionParams,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';

const PAIRED_CREATE_ACTION = 'owner.chat.pairedCreate.check';
const PAIRED_CREATE_OWNER_SCOPE = 'core:chat-paired-create';

export const PAIRED_CREATE_PREPARE_DEADLINE_MS = 30_000;
export const PAIRED_CREATE_COMMIT_DEADLINE_MS = 2_000;

type CreateTabAction = Extract<
  CanopyInstructionParams<'core.chat.create'>['action'],
  { type: 'chat.create_tab' }
>;
type PairedCreateResult = Extract<
  WorkerPipelineOwnerResult,
  { readonly kind: 'chat.pairedCreate.check' }
>;
type PairedCreateSeed = NonNullable<PairedCreateResult['seed']>;
type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = State['tabsFile']['tabs'][number];
type TransactOptions = Parameters<ChatStateV2Repository['transactWith']>[2];

export interface PairedCreateTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly guardId: string;
}

export interface DaemonPairedCreateHooks {
  prepare(target: PairedCreateTarget): Promise<PairedCreateSeed>;
  assertMayCommit(target: PairedCreateTarget): Promise<void>;
}

function hooksUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This computer could not check the paired session.',
    details: { reason: 'paired_create_hooks_unavailable' },
    retry: { kind: 'never' },
  });
}

function refused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'The paired session may not create this chat.',
    details: { reason: 'paired_create_refused' },
    retry: { kind: 'never' },
  });
}

export function createDaemonPairedCreateHooks({
  owner,
}: {
  readonly owner:
    | Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>
    | undefined;
}): DaemonPairedCreateHooks {
  const check = async (
    target: PairedCreateTarget,
    phase: 'prepare' | 'commit',
    deadlineMs: number,
  ): Promise<PairedCreateResult> => {
    if (
      !owner?.ownerSubscribed() ||
      !owner.broker.servesOwner(
        PAIRED_CREATE_ACTION,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[PAIRED_CREATE_ACTION],
      )
    )
      throw hooksUnavailable();
    let answer: WorkerPipelineOwnerResult | undefined;
    try {
      const { result } = await owner.broker.raiseOwner(
        {
          requestId: randomUUID(),
          executionId: PAIRED_CREATE_OWNER_SCOPE,
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          request: { action: PAIRED_CREATE_ACTION, phase, ...target },
        },
        AbortSignal.timeout(deadlineMs),
      );
      answer = result.status === 'owner' ? result.value : undefined;
    } catch {
      throw hooksUnavailable();
    }
    if (answer?.kind !== 'chat.pairedCreate.check') throw hooksUnavailable();
    if (!answer.allowed) throw refused();
    return answer;
  };
  return {
    prepare: async (target) => {
      const { seed } = await check(
        target,
        'prepare',
        PAIRED_CREATE_PREPARE_DEADLINE_MS,
      );
      if (!seed) throw hooksUnavailable();
      return seed;
    },
    assertMayCommit: async (target) => {
      await check(target, 'commit', PAIRED_CREATE_COMMIT_DEADLINE_MS);
    },
  };
}

export function pairedFileTabCheck(
  hooks: DaemonPairedCreateHooks | undefined,
  {
    guardId,
    ...target
  }: Omit<PairedCreateTarget, 'guardId'> & {
    readonly guardId: string | undefined;
  },
): () => Promise<void> {
  if (guardId === undefined) throw refused();
  if (!hooks) throw hooksUnavailable();
  return () => hooks.assertMayCommit({ ...target, guardId });
}

export async function commitPairedCreate(input: {
  readonly hooks: DaemonPairedCreateHooks | undefined;
  readonly repository: ChatStateV2Repository;
  readonly target: PairedCreateTarget;
  readonly action: CreateTabAction;
  readonly transact: TransactOptions;
  readonly buildTab: (action: CreateTabAction) => PersistedTab;
  readonly scopeRefusal: () => Promise<string | undefined>;
}): Promise<{
  revision: number;
  outcome: 'applied' | 'already_applied' | 'not_found' | 'rejected';
  reason?: string;
  existingChatId?: string;
}> {
  const { hooks, repository, target, action, transact } = input;
  if (!hooks) throw hooksUnavailable();
  const { aiCreditsRouting, activate, starter, ...seed } =
    await hooks.prepare(target);
  const built = input.buildTab({
    ...seed,
    type: 'chat.create_tab',
    tabId: action.tabId,
    ...(action.planMode === undefined ? {} : { planMode: action.planMode }),
    ...(action.pluginSelections === undefined
      ? {}
      : { pluginSelections: action.pluginSelections }),
  });
  const tab: PersistedTab = aiCreditsRouting
    ? { ...built, aiCreditsRouting }
    : built;
  let refusal: string | undefined;
  let existingChatId: string | undefined;
  const committed = await repository.transactWith(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    async (current, _revision, context) => {
      await hooks.assertMayCommit(target);
      refusal = await input.scopeRefusal();
      existingChatId = undefined;
      if (refusal !== undefined) return [];
      if (
        current.tabsFile.tabs.some(({ id }) => id === tab.id) ||
        context.hasRemovedTab(tab.id)
      )
        return [];
      if (starter) {
        existingChatId = current.tabsFile.tabs.find(
          (candidate) => (candidate.kind ?? 'chat') === 'chat',
        )?.id;
        if (existingChatId !== undefined) return [];
      }
      return [
        { type: 'tab.created', tab },
        ...(current.tabsFile.activeTabId && !activate
          ? []
          : [{ type: 'tab.active_changed', activeTabId: tab.id } as const]),
      ];
    },
    { ...transact, preparePublish: () => hooks.assertMayCommit(target) },
  );
  if (refusal !== undefined)
    return {
      revision: committed.revision,
      outcome: 'rejected',
      reason: refusal,
    };
  const exists = committed.state.tabsFile.tabs.some(({ id }) => id === tab.id);
  if (!exists && existingChatId !== undefined)
    return {
      revision: committed.revision,
      outcome: 'already_applied',
      existingChatId,
    };
  return {
    revision: committed.revision,
    outcome: !exists
      ? 'not_found'
      : committed.applied
        ? 'applied'
        : 'already_applied',
  };
}

export function pairedRestoreCheck(
  hooks: DaemonPairedCreateHooks | undefined,
  target: PairedCreateTarget,
): () => Promise<void> {
  if (!hooks) throw hooksUnavailable();
  return () => hooks.assertMayCommit(target);
}

export function pairedContinuationCheck(
  hooks: DaemonPairedCreateHooks | undefined,
  target: PairedCreateTarget,
): () => Promise<void> {
  if (!hooks) throw hooksUnavailable();
  return () => hooks.assertMayCommit(target);
}

export async function summarizedTextIsCurrent(
  messages: PersistedTab['messages'],
  summarySha256: string,
): Promise<boolean> {
  const read = messages[Symbol.iterator]();
  type Read = AsyncIterator<PersistedTab['messages'][number]>;
  const text = await buildHandoffSummaryInputFromTranscript({
    [Symbol.asyncIterator]: (): Read => ({
      next: (): ReturnType<Read['next']> => Promise.resolve(read.next()),
    }),
  });
  return createHash('sha256').update(text).digest('hex') === summarySha256;
}
