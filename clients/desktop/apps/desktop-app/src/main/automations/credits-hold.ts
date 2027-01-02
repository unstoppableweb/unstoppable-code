import type {
  ExecutionState,
  PipelineChatSendRecord,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import { listExecutionChatSends } from '@canopy/execution-engine/node/pipelines/executor/chat-sends';
import {
  isBotId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { PIPELINE_HOST_FAILURE_REASON_OUTPUT } from '@canopy/execution-engine/pipelines/host-actions';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  creditsHoldIsCurrent,
  creditsHoldScheduleKey,
} from '@canopy/protocol/automations/credits-hold';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { findFailedRun } from '../pipelines/failed-run';

export {
  creditsHoldIsCurrent,
  creditsHoldWorkflowRevision,
} from '@canopy/protocol/automations/credits-hold';

export function executionOutOfAiCredits(state: ExecutionState): boolean {
  if (state.status === 'paused')
    return state.status_reasons.some(
      (reason) =>
        reason.code === 'credits_depleted' && reason.account_scope !== 'native',
    );
  return state.status === 'failure' && refusalStep(state) !== undefined;
}

const WAIT_FOR_AGENT_REPLY_STEP = 'builtin/wait-for-agent-reply';

function refusalStep(state: ExecutionState): StepResult | undefined {
  for (const [jobId, job] of Object.entries(state.jobs)) {
    if ((job.conclusion ?? job.status) !== 'failure') continue;
    for (const [stepId, step] of Object.entries(job.steps)) {
      if (
        step.status !== 'failure' ||
        (step.conclusion ?? 'failure') !== 'failure'
      )
        continue;
      if (step.credits_refusal !== undefined) return step;
      if (
        step.outputs[PIPELINE_HOST_FAILURE_REASON_OUTPUT] === 'no_credits' &&
        state.job_definitions[jobId]?.steps.find(({ id }) => id === stepId)
          ?.uses === WAIT_FOR_AGENT_REPLY_STEP
      )
        return step;
    }
  }
  return undefined;
}

export function refusingExecution(
  state: ExecutionState,
  load: (executionId: string) => Promise<ExecutionState | null>,
): Promise<ExecutionState | undefined> {
  return findFailedRun(state, load, executionOutOfAiCredits);
}

export function refusalSignInProvider(
  state: ExecutionState,
): 'claude' | 'codex' | 'either' | undefined {
  return refusalStep(state)?.credits_refusal?.sign_in_provider;
}

export interface RefusedReply {
  billingOwner?: WorkOwner;
  address?: PipelineChatSendRecord['address'];
}

export function refusedReply(state: ExecutionState): RefusedReply | undefined {
  const step = refusalStep(state);
  if (step === undefined) return undefined;
  const refusal = step.credits_refusal;
  const recorded = refusal ? refusal.billing_owner : step.outputs.billing_owner;
  const billingOwner =
    recorded === undefined || recorded === ''
      ? null
      : parseWorkspaceContext(recorded);
  const turnId =
    refusal !== undefined && refusal.billing_owner !== ''
      ? undefined
      : step.outputs.turn_id;
  const send =
    turnId === undefined || turnId === ''
      ? undefined
      : listExecutionChatSends(state).find(
          (entry) => entry.userMessageId === turnId || entry.turnId === turnId,
        );
  return {
    ...(billingOwner ? { billingOwner } : {}),
    ...(send ? { address: send.address } : {}),
  };
}

export async function pausedRefusalOwner(
  activity: Pick<ScheduledActivity, 'executionContext' | 'action'>,
  state: ExecutionState,
  load: (executionId: string) => Promise<ExecutionState | null>,
): Promise<WorkOwner> {
  let paused = state;
  let child = false;
  for (let depth = 0; depth < MAX_NESTED_STEP_DEPTH; depth += 1) {
    const childId = paused.status_reasons.find(
      (reason) =>
        reason.code === 'credits_depleted' && reason.account_scope !== 'native',
    )?.source.child_execution_id;
    if (childId === undefined) break;
    const next = await load(childId);
    if (!next || !executionOutOfAiCredits(next)) break;
    paused = next;
    child = true;
  }
  if (!child) return refusalBillingOwner(activity, 'agent_step');
  if (paused.project_id === undefined) return { kind: 'personal' };
  return (
    (await refusedChatWallet(
      {
        kind: 'project',
        projectId: paused.project_id,
        taskId: paused.worktree_id ?? '',
        chatId: '',
      },
      contextOwner(activity),
    )) ?? contextOwner(activity)
  );
}

export async function refusedChatWallet(
  address: PipelineChatSendRecord['address'],
  scheduleOwner: WorkOwner,
): Promise<WorkOwner | undefined> {
  if (address.kind === 'bot' || isBotProjectId(address.projectId)) {
    const projectId =
      address.kind === 'project'
        ? address.projectId
        : isBotId(address.botId)
          ? projectIdForBotId(address.botId)
          : undefined;
    if (projectId === undefined) return undefined;
    if (address.chatId === '' || address.taskId === '') return scheduleOwner;
    const { resolveAiCreditsScopeOwner } = await import('../agents/work-owner');
    return resolveAiCreditsScopeOwner(
      {
        kind: 'work',
        projectId,
        worktreeId: address.taskId,
        chatId: address.chatId,
      },
      { askOnce: true },
    );
  }
  const { resolveWorkOwnerOrganization } = await import('../lib/work-owner');
  const owner = await resolveWorkOwnerOrganization(
    { projectId: address.projectId, worktreeId: address.taskId },
    () => Promise.resolve(scheduleOwner),
  );
  if (owner.kind === 'organization')
    return { kind: 'organization', organizationId: owner.organizationId };
  return owner.kind === 'none' ? { kind: 'personal' } : undefined;
}

export function contextOwner(
  activity: Pick<ScheduledActivity, 'executionContext'>,
): WorkOwner {
  const context =
    activity.executionContext === undefined
      ? null
      : parseWorkspaceContext(activity.executionContext);
  return context ?? { kind: 'personal' };
}

export type CreditsRefusalSource = 'chat_reply' | 'agent_step';

export function refusalBillingOwner(
  activity: Pick<ScheduledActivity, 'executionContext' | 'action'>,
  source: CreditsRefusalSource,
): WorkOwner {
  const action = activity.action;
  if (
    source === 'agent_step' &&
    action.type === 'worktree_pipeline' &&
    action.target?.kind === 'global'
  )
    return { kind: 'personal' };
  return contextOwner(activity);
}

export function creditsWorkOwner(
  activity: Pick<ScheduledActivity, 'executionContext' | 'creditsHold'>,
): WorkOwner {
  const hold = activity.creditsHold;
  if (hold?.owner === 'organization' && hold.organizationId !== undefined)
    return { kind: 'organization', organizationId: hold.organizationId };
  if (hold?.owner === 'personal') return { kind: 'personal' };
  return contextOwner(activity);
}

export function holdForCredits(
  activity: ScheduledActivity,
  billed: WorkOwner,
  now: Date,
  workflowRevision?: string,
  runStartedAt?: string,
  signInProvider?: 'claude' | 'codex' | 'either',
): boolean {
  if (!activity.enabled || activity.schedule.kind !== 'cron') return false;
  const current = creditsHoldIsCurrent(activity)
    ? activity.creditsHold
    : undefined;
  if (
    current !== undefined &&
    (runStartedAt === undefined ||
      (current.runStartedAt !== undefined &&
        Date.parse(current.runStartedAt) >= Date.parse(runStartedAt)))
  )
    return false;
  activity.creditsHold = {
    since: current?.since ?? now.toISOString(),
    ...(billed.kind === 'organization'
      ? { owner: 'organization', organizationId: billed.organizationId }
      : { owner: 'personal' }),
    scheduleKey: creditsHoldScheduleKey(activity),
    ...(workflowRevision === undefined ? {} : { workflowRevision }),
    ...(runStartedAt === undefined ? {} : { runStartedAt }),
    ...(signInProvider === undefined ? {} : { signInProvider }),
  };
  return true;
}

export function agentVisibleActivity<T extends ScheduledActivity>(
  activity: T,
): T {
  const hold = activity.creditsHold;
  if (hold?.organizationId === undefined) return activity;
  const own = contextOwner(activity);
  if (own.kind === 'organization' && own.organizationId === hold.organizationId)
    return activity;
  const { organizationId: _hidden, ...visible } = hold;
  void _hidden;
  return { ...activity, creditsHold: visible };
}

export function dropStaleCreditsHold(activity: ScheduledActivity): boolean {
  if (!activity.creditsHold || creditsHoldIsCurrent(activity)) return false;
  delete activity.creditsHold;
  return true;
}

const EMPTY_ANSWER_TTL_MS = 5 * 60_000;
const RETRY_AFTER_MS = 60_000;

type ReadCreditsSpendable = (owner: WorkOwner) => Promise<boolean | null>;

function ownerKey(owner: WorkOwner): string {
  return owner.kind === 'personal' ? 'personal' : `org:${owner.organizationId}`;
}

export class CreditsSpendability {
  private readonly answers = new Map<
    string,
    { spendable: boolean | null; at: number }
  >();
  private readonly reads = new Map<string, Promise<void>>();
  private generation = 0;
  private readonly ownerGenerations = new Map<string, number>();
  private watching = false;

  constructor(
    private readonly read: ReadCreditsSpendable,
    private readonly watchAccount: (onChange: () => void) => void,
  ) {}

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.watchAccount(() => {
      this.generation += 1;
      this.answers.clear();
      this.reads.clear();
    });
  }

  forget(owner: WorkOwner): void {
    const key = ownerKey(owner);
    this.answers.delete(key);
    this.reads.delete(key);
    this.ownerGenerations.set(key, (this.ownerGenerations.get(key) ?? 0) + 1);
  }

  peek(owner: WorkOwner): boolean | undefined {
    const answer = this.answers.get(ownerKey(owner));
    if (!answer) return undefined;
    const ttl =
      answer.spendable === false ? EMPTY_ANSWER_TTL_MS : RETRY_AFTER_MS;
    if (Date.now() - answer.at >= ttl) return undefined;
    return answer.spendable === true;
  }

  async refresh(owner: WorkOwner): Promise<void> {
    this.watch();
    const key = ownerKey(owner);
    const running = this.reads.get(key);
    if (running) {
      await running;
      return;
    }
    if (this.peek(owner) !== undefined) return;
    const generation = this.generation;
    const ownerGeneration = this.ownerGenerations.get(key) ?? 0;
    const read = (async (): Promise<void> => {
      let spendable: boolean | null;
      try {
        spendable = await this.read(owner);
      } catch {
        spendable = null;
      }
      if (
        generation !== this.generation ||
        ownerGeneration !== (this.ownerGenerations.get(key) ?? 0)
      )
        return;
      this.answers.set(key, { spendable, at: Date.now() });
    })();
    this.reads.set(key, read);
    try {
      await read;
    } finally {
      if (this.reads.get(key) === read) this.reads.delete(key);
    }
  }
}

export function watchCreditsAccount(onChange: () => void): void {
  void import('../lib/canopy-cloud-account-store').then(
    ({ subscribeCanopyCloudAccountChanges }) => {
      subscribeCanopyCloudAccountChanges(onChange);
    },
  );
}

export async function readCreditsSpendable(
  owner: WorkOwner,
): Promise<boolean | null> {
  const { allowsAutomaticCall } = await import('../local-only/policy');
  if (!allowsAutomaticCall('automations.credits-hold-balance')) return null;
  const { loadCanopyCloudAiCreditsBalance } = await import('../ipc/settings');
  const balance = await loadCanopyCloudAiCreditsBalance(owner);
  if (!balance) return null;
  return (
    balance.eligible ||
    (owner.kind === 'organization' && balance.orgFundingAvailable === true)
  );
}
