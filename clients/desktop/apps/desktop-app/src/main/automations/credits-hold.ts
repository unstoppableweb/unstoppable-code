// CAN-5727: a recurring schedule stops starting runs once one of its scheduled
// runs is refused for want of AI Credits. Each due time then reads the
// balance its runs bill to: with none, the time passes without a run (no new
// task, worktree, run row or notification); once there are credits again,
// that due time runs as usual. Missed times are never made up, so a top-up
// made for something else doesn't start a burst of background runs.
//
// This module decides when a run counts as refused for credits and keeps the
// balance answers; the scheduler (`runDueCheck`) applies them.

import type {
  ExecutionState,
  PipelineChatSendRecord,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import { listExecutionChatSends } from '@canopy/execution-engine/node/pipelines/executor/chat-sends';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { PIPELINE_HOST_FAILURE_REASON_OUTPUT } from '@canopy/execution-engine/pipelines/host-actions';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  creditsHoldIsCurrent,
  creditsHoldScheduleKey,
} from '@canopy/protocol/automations/credits-hold';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';

export {
  creditsHoldIsCurrent,
  creditsHoldWorkflowRevision,
} from '@canopy/protocol/automations/credits-hold';

/**
 * Whether an execution stopped because AI Credits ran out. A paused one by
 * an active `credits_depleted` pause (not a provider's own workspace
 * credits); a failed one by a `wait-for-agent-reply` step whose watched turn
 * was refused for credits and whose failure failed its job. A refusal a
 * `continue-on-error` step outlived doesn't count.
 */
export function executionOutOfAiCredits(state: ExecutionState): boolean {
  if (state.status === 'paused')
    return state.status_reasons.some(
      (reason) =>
        reason.code === 'credits_depleted' && reason.account_scope !== 'native',
    );
  return state.status === 'failure' && refusalStep(state) !== undefined;
}

const WAIT_FOR_AGENT_REPLY_STEP = 'builtin/wait-for-agent-reply';

const RUN_PIPELINE_STEP = 'builtin/run-pipeline';

/**
 * The failed step whose credit refusal failed its job: the engine's record
 * on the step (a reply wait, or a composite action that failed on one), or,
 * for a record from before it, a reply wait's own reason. Only the engine
 * and the host write these, so a script's output never counts.
 */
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

/**
 * The execution whose refusal failed `state`'s run: `state` itself, or a
 * child workflow whose `builtin/run-pipeline` step failed the run, read with
 * `load`. Only the engine's own records count, as at the top level, so a
 * script's output never does. Undefined when no refusal failed the run.
 */
export async function refusingExecution(
  state: ExecutionState,
  load: (executionId: string) => Promise<ExecutionState | null>,
  depth = 0,
): Promise<ExecutionState | undefined> {
  if (executionOutOfAiCredits(state)) return state;
  // Nesting stops where the executor's does, so no child it ran is missed.
  if (state.status !== 'failure' || depth >= MAX_NESTED_STEP_DEPTH)
    return undefined;
  for (const [jobId, job] of Object.entries(state.jobs))
    for (const [stepId, step] of Object.entries(job.steps)) {
      // A `run-pipeline` step's own child, or the child a composite action
      // failed on: both are the engine's records.
      const childId =
        step.failed_child_execution_id ??
        (state.job_definitions[jobId]?.steps.find(({ id }) => id === stepId)
          ?.uses === RUN_PIPELINE_STEP
          ? step.child_execution_id
          : undefined);
      if (
        childId === undefined ||
        (job.conclusion ?? job.status) !== 'failure' ||
        step.status !== 'failure' ||
        (step.conclusion ?? 'failure') !== 'failure'
      )
        continue;
      const child = await load(childId);
      const refusing = child
        ? await refusingExecution(child, load, depth + 1)
        : undefined;
      if (refusing) return refusing;
    }
  return undefined;
}

/**
 * The provider whose own sign-in also runs the model a run was refused on,
 * as the engine recorded it with the refusal (`either` when Claude's or
 * Codex's does); undefined when only credits fix it.
 */
export function refusalSignInProvider(
  state: ExecutionState,
): 'claude' | 'codex' | 'either' | undefined {
  return refusalStep(state)?.credits_refusal?.sign_in_provider;
}

/** What a run refused at a reply wait says about the chat it watched. */
export interface RefusedReply {
  /** The wallet the wait recorded the watched chat billing. */
  billingOwner?: WorkOwner;
  /** The send whose turn the wait watched, for runs from before that. */
  address?: PipelineChatSendRecord['address'];
}

/**
 * For a run refused at a reply wait, the chat the wait watched, from the
 * refusal that failed the run, as `executionOutOfAiCredits` counts it: one a
 * `continue-on-error` step or job outlived billed a wallet the hold must not
 * read. Undefined when no such refusal is recorded.
 */
export function refusedReply(state: ExecutionState): RefusedReply | undefined {
  const step = refusalStep(state);
  if (step === undefined) return undefined;
  // A composite's outputs are its own; only the engine's record names the
  // wallet there. A reply wait from before that record has its outputs.
  const refusal = step.credits_refusal;
  const recorded = refusal ? refusal.billing_owner : step.outputs.billing_owner;
  const billingOwner =
    recorded === undefined || recorded === ''
      ? null
      : parseWorkspaceContext(recorded);
  // Without a recorded wallet, the send the watched turn answered names it.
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

/**
 * CAN-5727: the wallet a workflow paused for credits billed. The pause names
 * the child workflow it came from, if any; the deepest one ran the refused
 * agent step. A child that runs in no project bills Personal; one in a
 * project bills that project's owner. Without a child, the schedule's own
 * target decides, as `refusalBillingOwner` reads it.
 */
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

/**
 * The wallet a refused chat's turn billed: Personal for a Bot chat, else the
 * owner of the chat's project as the schedule's context reads it. Undefined
 * when that owner can't be established.
 */
export async function refusedChatWallet(
  address: PipelineChatSendRecord['address'],
  scheduleOwner: WorkOwner,
): Promise<WorkOwner | undefined> {
  if (address.kind === 'bot' || isBotProjectId(address.projectId))
    return { kind: 'personal' };
  const { resolveWorkOwnerOrganization } = await import('../lib/work-owner');
  const owner = await resolveWorkOwnerOrganization(
    { projectId: address.projectId, worktreeId: address.taskId },
    () => Promise.resolve(scheduleOwner),
  );
  if (owner.kind === 'organization')
    return { kind: 'organization', organizationId: owner.organizationId };
  return owner.kind === 'none' ? { kind: 'personal' } : undefined;
}

/** The context a schedule was enabled in, as a billing owner. */
export function contextOwner(
  activity: Pick<ScheduledActivity, 'executionContext'>,
): WorkOwner {
  const context =
    activity.executionContext === undefined
      ? null
      : parseWorkspaceContext(activity.executionContext);
  return context ?? { kind: 'personal' };
}

/**
 * What refused a run: a Bot chat's reply, another chat's reply, or one of
 * the workflow's own agent steps.
 */
export type CreditsRefusalSource =
  | 'bot_chat_reply'
  | 'chat_reply'
  | 'agent_step';

/**
 * The wallet a refused run billed. A Bot chat bills Personal; any other chat
 * bills its owner, the context the schedule runs as; an agent step of a
 * workflow that runs in no project bills Personal.
 */
export function refusalBillingOwner(
  activity: Pick<ScheduledActivity, 'executionContext' | 'action'>,
  source: CreditsRefusalSource,
): WorkOwner {
  if (source === 'bot_chat_reply') return { kind: 'personal' };
  const action = activity.action;
  if (
    source === 'agent_step' &&
    action.type === 'worktree_pipeline' &&
    action.target?.kind === 'global'
  )
    return { kind: 'personal' };
  return contextOwner(activity);
}

/** The wallet a held schedule reads again: the one its refused run billed. */
export function creditsWorkOwner(
  activity: Pick<ScheduledActivity, 'executionContext' | 'creditsHold'>,
): WorkOwner {
  const hold = activity.creditsHold;
  if (hold?.owner === 'organization' && hold.organizationId !== undefined)
    return { kind: 'organization', organizationId: hold.organizationId };
  if (hold?.owner === 'personal') return { kind: 'personal' };
  return contextOwner(activity);
}

/**
 * Hold a recurring, enabled schedule after a run refused while billing
 * `billed`. A one-time schedule's refused run already used it. Returns
 * whether it changed.
 */
export function holdForCredits(
  activity: ScheduledActivity,
  billed: WorkOwner,
  now: Date,
  /** A project workflow's revision in its checkout; see `workflowRevision`. */
  workflowRevision?: string,
  /** When the refused run started; a newer refusal replaces an older one's. */
  runStartedAt?: string,
  /** The provider whose own sign-in also runs the refused model. */
  signInProvider?: 'claude' | 'codex' | 'either',
): boolean {
  if (!activity.enabled || activity.schedule.kind !== 'cron') return false;
  const current = creditsHoldIsCurrent(activity)
    ? activity.creditsHold
    : undefined;
  // A hold set by this run or a newer one stands; a newer refusal (an
  // overlapping run that billed another wallet, say) replaces it.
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

/**
 * A schedule as an agent reads it (CAN-5727): a hold names the organization
 * its refused chat billed only when that is the schedule's own organization,
 * so a schedule read never tells an agent another organization's ID. The
 * hold, its owner kind and time stay; the app's own views read the record.
 */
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

/** Drops a hold that no longer counts. Returns whether it changed. */
export function dropStaleCreditsHold(activity: ScheduledActivity): boolean {
  if (!activity.creditsHold || creditsHoldIsCurrent(activity)) return false;
  delete activity.creditsHold;
  return true;
}

/** An empty balance is read again after this long. */
const EMPTY_ANSWER_TTL_MS = 5 * 60_000;
/** A failed or funded read is never reused past this. */
const RETRY_AFTER_MS = 60_000;

/** Whether the owner can pay for a credits-routed run; null when unknown. */
type ReadCreditsSpendable = (owner: WorkOwner) => Promise<boolean | null>;

function ownerKey(owner: WorkOwner): string {
  return owner.kind === 'personal' ? 'personal' : `org:${owner.organizationId}`;
}

/**
 * The latest balance answer per billing owner, for the signed-in account.
 * The scheduler reads it synchronously inside its pass; a missing or stale
 * answer starts one read, after which the held schedules are checked again.
 * An account change forgets every answer, and a read that was running then
 * keeps nothing.
 */
export class CreditsSpendability {
  private readonly answers = new Map<
    string,
    { spendable: boolean | null; at: number }
  >();
  private readonly reads = new Map<string, Promise<void>>();
  private generation = 0;
  /** Per wallet: bumped by {@link forget}, so a read begun before is dropped. */
  private readonly ownerGenerations = new Map<string, number>();
  private watching = false;

  constructor(
    private readonly read: ReadCreditsSpendable,
    private readonly watchAccount: (onChange: () => void) => void,
    private readonly clock: () => number = Date.now,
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

  /**
   * A refusal just billed `owner`: an earlier answer, or a read begun before
   * it, no longer says the wallet has credits.
   */
  forget(owner: WorkOwner): void {
    const key = ownerKey(owner);
    this.answers.delete(key);
    this.reads.delete(key);
    this.ownerGenerations.set(key, (this.ownerGenerations.get(key) ?? 0) + 1);
  }

  /**
   * `true` or `false` from a recent read, or `undefined` when none is fresh
   * enough to act on (the scheduler then waits for {@link refresh}). A read
   * that failed counts as no credits until it may be tried again, so a held
   * schedule never runs on a guess.
   */
  peek(owner: WorkOwner): boolean | undefined {
    const answer = this.answers.get(ownerKey(owner));
    if (!answer) return undefined;
    const ttl =
      answer.spendable === false ? EMPTY_ANSWER_TTL_MS : RETRY_AFTER_MS;
    if (this.clock() - answer.at >= ttl) return undefined;
    return answer.spendable === true;
  }

  /**
   * Reads the owner's balance, or waits for the read already running. When
   * {@link peek} answers `undefined`, a call always leaves a fresh answer.
   */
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
      // Read for an account that is no longer the signed-in one, or begun
      // before a refusal billed this wallet.
      if (
        generation !== this.generation ||
        ownerGeneration !== (this.ownerGenerations.get(key) ?? 0)
      )
        return;
      this.answers.set(key, { spendable, at: this.clock() });
    })();
    this.reads.set(key, read);
    try {
      await read;
    } finally {
      if (this.reads.get(key) === read) this.reads.delete(key);
    }
  }
}

/** Calls `onChange` whenever the signed-in cloud account changes. */
export function watchCreditsAccount(onChange: () => void): void {
  void import('../lib/canopy-cloud-account-store').then(
    ({ subscribeCanopyCloudAccountChanges }) => {
      subscribeCanopyCloudAccountChanges(onChange);
    },
  );
}

/**
 * The production balance read: the AI Credits balance as the owner's runs
 * see it. A personal run pays from the personal wallet; an organization
 * run also from its organization's pool. Unknown (null) only when the
 * balance itself can't be read.
 */
export async function readCreditsSpendable(
  owner: WorkOwner,
): Promise<boolean | null> {
  // An automatic call: unknown where the build forbids it, so a hold stays
  // until the schedule is edited or switched (docs/local-only-build.md).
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
