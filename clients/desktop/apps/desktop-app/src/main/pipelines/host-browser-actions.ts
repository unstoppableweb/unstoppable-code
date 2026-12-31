import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import {
  workflowBrowserExecutionId,
  workflowBrowserRunChatId,
  workflowBrowserStepKey,
} from '@canopy/protocol/bots/workflow-browser-chat';
import type { BotApprovalRow } from '@canopy/protocol/canopy-core';
import { PipelineHostRefusal } from '@canopy/execution-engine/pipelines/host-actions';
import {
  browserSiteOf,
  emptyBrowserActionsOutputs,
  parseBrowserStepActions,
  type BrowserActionsInputs,
  type BrowserStepAction,
} from '@canopy/execution-engine/pipelines/host-browser-actions';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
  PipelineHostActionResult,
  PipelineHostRunResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { calledUserPipelineIdsIn } from '../automations/workflow-schedules';
import { registerApprovalSession } from '../approvals/approval-session-registry';
import { createApprovalSession } from '../approvals/approval-service';
import {
  stampedBotModeOrigins,
  type TurnBotModeOrigins,
} from '../bots/bot-mode-origins';
import { recordBotSignInNeeded } from '../bots/bot-sign-in-needed';
import {
  BOT_UPLOAD_CANNOT_WAIT_MESSAGE,
  BOT_UPLOAD_EXPIRED_MESSAGE,
  BOT_UPLOAD_UNAVAILABLE_MESSAGE,
  hostWorkflowUploads,
} from '../browser/bot-upload-approval';
import { getBrowserService } from '../browser/browser-service-registry';
import { dispatchWorkflowBrowserAction } from '../canopy-tools/worktree-actions';
import {
  answerBotApprovalInDaemon,
  listBotApprovalsInDaemon,
} from '../lib/daemon-bots-route';
import {
  appendBrowserStepJournal,
  readBrowserStepJournal,
  startedBrowserChanges,
  withdrawnUploads,
  type BrowserStepJournalEntry,
} from './browser-step-journal';
import {
  browserStepHistoryDir,
  UPLOAD_WAITING_MESSAGE,
} from './browser-step-history';
import { runBrowserStepPage, type UploadVerdict } from './browser-step-page';
import {
  browserStepRunState,
  canBrowserStepWait,
  findPausedBrowserStep,
  resumePausedBrowserStep,
  type BrowserStepPlace,
} from './browser-step-resume';
import {
  resolveTask,
  type PipelineHostOwnerCheck,
} from './host-task-resolution';
import { browserStepRefusal } from './pipeline-browser-step-approval';
import {
  isPipelineCancelAsked,
  readStoredPipelineExecution,
} from './pipeline-worker-host';

const DEADLINE_GRACE_MS = 3_000;
const PAUSED_POLL_MS = 5_000;
const REATTACH_POLL_MS = 500;

const PROFILE_BUSY_MESSAGE =
  "Another workflow step was still using this browser profile, so this one didn't start.";

interface BrowserStepScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface BrowserStepHome {
  readonly scope: BrowserStepScope;
  readonly workspace: string;
}

interface BrowserStepDeps {
  readonly assertTargetOwner: PipelineHostOwnerCheck;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

function digestOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stopped(): Error {
  return new DOMException('The browser step stopped.', 'AbortError');
}

const profileLines = new Map<string, Promise<void>>();

async function takeProfileTurn(
  profileId: string,
  signal: AbortSignal,
): Promise<() => void> {
  const ahead = profileLines.get(profileId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const line = ahead.then(() => turn);
  profileLines.set(profileId, line);
  void line.then(() => {
    if (profileLines.get(profileId) === line) profileLines.delete(profileId);
  });
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    onAbort = (): void => resolve('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  if (signal.aborted) onAbort();
  const first = await Promise.race([ahead, aborted]);
  signal.removeEventListener('abort', onAbort);
  if (first === 'aborted') {
    release();
    throw stopped();
  }
  return release;
}

async function assertScope(
  scope: BrowserStepScope,
  caller: PipelineHostActionCaller,
  assertTargetOwner: PipelineHostOwnerCheck,
): Promise<void> {
  const botId = botIdForProjectId(scope.projectId);
  const { target } = await resolveTask(
    botId === null
      ? {
          kind: 'project',
          projectId: scope.projectId,
          taskId: scope.worktreeId,
        }
      : { kind: 'bot', botId, taskId: scope.worktreeId },
    caller,
    undefined,
    true,
  );
  await assertTargetOwner(caller, target);
}

async function resolveHome(
  caller: PipelineHostActionCaller,
  assertTargetOwner: PipelineHostOwnerCheck,
): Promise<BrowserStepHome> {
  const state = await readStoredPipelineExecution(caller.executionId);
  const startedBy = caller.agentOrigin?.projectId;
  const projectId =
    state?.project_id ??
    (startedBy !== undefined && isBotProjectId(startedBy)
      ? startedBy
      : undefined);
  const inBotHome = projectId !== undefined && isBotProjectId(projectId);
  const worktreeId =
    state?.worktree_id ?? (inBotHome ? BOT_PRIMARY_SCOPE_ID : undefined);
  const place =
    projectId === undefined || worktreeId === undefined
      ? undefined
      : { projectId, worktreeId };
  const bot =
    !inBotHome && startedBy !== undefined && isCustomBotProject(startedBy)
      ? { projectId: startedBy, worktreeId: BOT_PRIMARY_SCOPE_ID }
      : undefined;
  const scope = bot ?? place;
  if (scope === undefined)
    throw new PipelineHostRefusal(
      'validation_failed',
      "browser-actions needs a Bot or a task, so it knows which browser profile to use. Run the workflow in a task, or from the Bot's page.",
    );
  if (place !== undefined) await assertScope(place, caller, assertTargetOwner);
  if (bot !== undefined) await assertScope(bot, caller, assertTargetOwner);
  const workspace = state?.global_workspace_dir ?? state?.cwd;
  if (workspace === undefined)
    throw new PipelineHostRefusal(
      'validation_failed',
      "browser-actions couldn't find this run's folder. Run the workflow in a task, or from the Bot's page.",
    );
  return { scope, workspace };
}

function parseDeclaredActions(
  inputs: BrowserActionsInputs,
): BrowserStepAction[] {
  const parsed = parseBrowserStepActions(inputs.actions);
  if (!parsed.ok)
    throw new PipelineHostRefusal('validation_failed', parsed.message);
  for (const [index, action] of parsed.value.entries()) {
    if (action.type !== 'browser.open' && action.type !== 'browser.navigate')
      continue;
    const site = browserSiteOf(action.url ?? '');
    if (site === null || !inputs.sites.includes(site))
      throw new PipelineHostRefusal(
        'navigation_blocked',
        `Action ${index + 1} goes to ${site ?? 'an unknown address'}, which isn't one of the step's sites. Nothing ran.`,
      );
  }
  return parsed.value;
}

function refuseRepeat(history: readonly BrowserStepJournalEntry[]): void {
  const started = startedBrowserChanges(history);
  const last = started[started.length - 1];
  if (last !== undefined)
    throw new PipelineHostRefusal(
      'outcome_unknown',
      `An earlier try of this step got as far as action ${last.action} (${last.type}), which may have changed the page. The step didn't start again, so nothing runs twice. Check the site, then start a new run if it's still needed.`,
    );
}

class BrowserStepOperation {
  readonly fingerprint: string;
  readonly result: Promise<PipelineHostActionResult>;
  readonly ended: Promise<void>;
  private readonly stop = new AbortController();
  private attached = false;
  private continuing = false;
  private waitingFor: string | null = null;
  private pauseId: string | null = null;
  private runs: readonly string[] = [];
  private uploadAction = 0;
  private uploadHeld = false;
  private upload: 'idle' | 'open' | 'sent' | 'ended' = 'idle';
  private staysSignedIn: () => Promise<boolean> = () => Promise.resolve(true);
  private staysOnSites: () => boolean = () => true;
  private verdict: UploadVerdict = 'none';
  private deadline: Promise<boolean> | null = null;
  private meetDeadline: () => void = () => undefined;
  private changed = deferred<void>();
  private pausedPoll: ReturnType<typeof setInterval> | undefined;
  private pollFailed = false;
  private historyDir = '';
  private journal: Promise<void> = Promise.resolve();
  private withdrawing: Promise<void> = Promise.resolve();
  private unapproved: string | undefined;

  constructor(
    private readonly inputs: BrowserActionsInputs,
    private readonly caller: PipelineHostActionCaller,
    private readonly deps: BrowserStepDeps,
    private readonly artifactsDir: string,
    private readonly forget: () => void,
  ) {
    this.fingerprint = digestOf(JSON.stringify(inputs));
    this.result = this.run();
    const settled = (): void => {
      clearInterval(this.pausedPoll);
      this.waitingFor = null;
      if (this.pausedPoll !== undefined && !this.attached) this.continueRun();
    };
    this.ended = this.result.then(settled, settled);
  }

  isStopped(): boolean {
    return this.stop.signal.aborted;
  }

  private place(): BrowserStepPlace {
    const { executionId, jobId, attempt } = this.caller;
    return { executionId, jobId, attempt, pauseId: this.pauseId };
  }

  private async notePause(): Promise<string> {
    const pauseId = randomUUID();
    try {
      await this.journal;
      await appendBrowserStepJournal(this.artifactsDir, {
        event: 'paused',
        pauseId,
      });
    } catch (error) {
      this.withdraw();
      throw error;
    }
    return pauseId;
  }

  private continueRun(): void {
    if (this.continuing || this.attached) return;
    this.continuing = true;
    void resumePausedBrowserStep({
      place: () => this.place(),
      pausedAlready: false,
      done: () => this.attached || this.waitingFor !== null,
    }).then((outcome) => {
      this.continuing = false;
      if (outcome === 'ended') {
        this.withdraw();
        this.forget();
      } else if (this.waitingFor === null) this.continueRun();
    });
  }

  private notify(): void {
    const { resolve } = this.changed;
    this.changed = deferred<void>();
    resolve();
  }

  async attach(signal: AbortSignal): Promise<PipelineHostRunResult> {
    this.attached = true;
    this.notify();
    const aborted = deferred<'aborted'>();
    const onAbort = (): void => aborted.resolve('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      for (;;) {
        const pauseId =
          this.waitingFor === null || signal.aborted
            ? null
            : await this.notePause();
        if (pauseId !== null && this.waitingFor !== null && !signal.aborted) {
          this.pauseId = pauseId;
          this.attached = false;
          this.watchPausedRun();
          return {
            status: 'paused',
            pauseId,
            message: UPLOAD_WAITING_MESSAGE,
            outputs: {},
          };
        }
        const next = await Promise.race([
          this.result.then((value) => ({ value })),
          aborted.promise,
          this.changed.promise,
        ]);
        if (next === 'aborted') {
          this.withdraw();
          throw stopped();
        }
        if (next !== undefined) return next.value;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private withdraw(): void {
    if (this.stop.signal.aborted) return;
    const grace = deferred<boolean>();
    this.meetDeadline = (): void => grace.resolve(true);
    this.deadline = grace.promise;
    setTimeout(() => grace.resolve(false), DEADLINE_GRACE_MS);
    this.stop.abort();
    this.notify();
  }

  finalizeOnDeadline(): Promise<PipelineHostActionResult> {
    this.withdraw();
    this.meetDeadline();
    return this.result.catch((error: unknown): PipelineHostActionResult => {
      if (!(error instanceof PipelineHostRefusal)) throw error;
      return {
        status: 'failure',
        failureReason: error.failureReason,
        error: error.message,
        outputs: emptyBrowserActionsOutputs(),
      };
    });
  }

  private watchPausedRun(): void {
    clearInterval(this.pausedPoll);
    this.pausedPoll = setInterval(() => {
      findPausedBrowserStep(this.place()).then(
        (paused) => {
          if (paused.kind === 'ended' && !this.attached) this.withdraw();
        },
        (error: unknown) => this.reportOnce(error),
      );
    }, PAUSED_POLL_MS);
  }

  private reportOnce(error: unknown): void {
    if (!this.pollFailed)
      reportMainAppError(error, { source: 'workflow_browser_step_paused' });
    this.pollFailed = true;
  }

  private async mayGoOn(): Promise<boolean> {
    while (!this.attached) {
      if (this.stop.signal.aborted) return false;
      const run = await this.runState();
      if (run === 'paused' || run === 'stopping') break;
      await Promise.race([this.changed.promise, delay(REATTACH_POLL_MS)]);
    }
    return !this.stop.signal.aborted;
  }

  private async runState(): Promise<'stopping' | 'paused' | 'going'> {
    const run = await browserStepRunState(this.place(), (executionIds) => {
      this.runs = executionIds;
    });
    if (run === 'stopping') this.withdraw();
    return run;
  }

  private async isStopping(): Promise<boolean> {
    return (await this.runState()) === 'stopping' || this.stop.signal.aborted;
  }

  private async mayWait(): Promise<boolean> {
    try {
      if (await canBrowserStepWait(this.place())) return true;
    } catch (error) {
      reportMainAppError(error, { source: 'workflow_browser_step_wait' });
    }
    if (!(await this.isStopping())) this.verdict = 'cannot_wait';
    return false;
  }

  private async refusalToAsk(
    chat: BrowserStepScope & { chatId: string },
  ): Promise<string | undefined> {
    try {
      const rows = await listBotApprovalsInDaemon({ chat });
      if (rows === null) return BOT_UPLOAD_UNAVAILABLE_MESSAGE;
      if (rows.some(({ state }) => state === 'expired')) {
        await this.record({
          event: 'withdrawn',
          action: this.uploadAction,
          type: 'browser.upload_files',
        });
        return BOT_UPLOAD_EXPIRED_MESSAGE;
      }
    } catch (error) {
      reportMainAppError(error, { source: 'workflow_browser_step_request' });
      return BOT_UPLOAD_UNAVAILABLE_MESSAGE;
    }
    return (await this.mayWait()) ? undefined : BOT_UPLOAD_CANNOT_WAIT_MESSAGE;
  }

  private async mayAttachUpload(): Promise<boolean> {
    if (!(await this.mayGoOn()) || (await this.isStopping())) return false;
    if (!(await this.mayWait())) return false;
    if ((await this.lostApproval()) !== undefined) return false;
    this.uploadHeld = false;
    await this.record({
      event: 'answered',
      action: this.uploadAction,
      type: 'browser.upload_files',
    });
    return !this.stop.signal.aborted;
  }

  private record(entry: BrowserStepJournalEntry): Promise<void> {
    const written = this.journal.then(() =>
      appendBrowserStepJournal(this.historyDir, entry),
    );
    this.journal = written.catch((error: unknown) => {
      reportMainAppError(error, { source: 'workflow_browser_step_journal' });
    });
    return written;
  }

  private async lostApproval(): Promise<string | undefined> {
    this.unapproved = await browserStepRefusal(this.caller.executionId, {
      jobId: this.caller.jobId,
      stepId: this.caller.stepId,
      sites: this.inputs.sites,
      calledBy: calledUserPipelineIdsIn,
    });
    return this.unapproved;
  }

  private async assertApproved(): Promise<void> {
    const unapproved = await this.lostApproval();
    if (unapproved !== undefined)
      throw new PipelineHostRefusal('approval_required', unapproved);
  }

  private origins(): TurnBotModeOrigins {
    return this.caller.botModeOrigins === undefined
      ? { kind: 'set', origins: [] }
      : stampedBotModeOrigins(this.caller.botModeOrigins);
  }

  private hostApprovals(
    chat: BrowserStepScope & { chatId: string },
    cwd: string,
  ): () => void {
    const session = createApprovalSession({
      sessionKey: chat.chatId,
      ...chat,
      chatTurn: false,
      trackChatTurn: false,
      provider: 'claude',
      workspaceRoot: cwd,
      mode: 'ask',
      sessionRules: [],
      getWindow: () => null,
    });
    const evaluate = async (
      check: Parameters<typeof session.check>[0],
    ): Promise<'allow' | 'deny' | 'prompt'> =>
      (await session.evaluate?.(check)) ?? 'deny';
    const unregister = registerApprovalSession(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
      {
        reevaluatePendingApprovals: () => Promise.resolve(),
        evaluate,
        check: async (check) => {
          const outcome = await evaluate(check);
          if (outcome === 'allow') return { decision: 'allow' };
          this.verdict = outcome === 'prompt' ? 'no_rule' : 'denied';
          return {
            decision: 'deny',
            message: 'Nobody can be asked during a workflow run.',
          };
        },
      },
    );
    const uploads = hostWorkflowUploads(chat, {
      origins: this.origins(),
      refusalToAsk: () => this.refusalToAsk(chat),
      onAwaiting: (approvalId) => {
        this.waitingFor = approvalId;
        this.uploadHeld = true;
        this.record({
          event: 'waiting',
          action: this.uploadAction,
          type: 'browser.upload_files',
        }).then(
          () => this.notify(),
          () => this.notify(),
        );
      },
      onAnswered: () => {
        this.waitingFor = null;
        this.notify();
        this.continueRun();
      },
      withdraw: () => this.withdrawRequests(chat),
      mayAttach: () => this.mayAttachUpload(),
      stopping: async () => {
        const stops =
          !(await this.staysSignedIn()) ||
          (await this.lostApproval()) !== undefined ||
          (await this.isStopping());
        if (stops || this.upload !== 'open' || !this.staysOnSites())
          return true;
        this.upload = 'sent';
        return false;
      },
    });
    return () => {
      uploads();
      unregister();
      session.dispose();
    };
  }

  private withdrawRequests(
    chat: BrowserStepScope & { chatId: string },
  ): Promise<void> {
    this.withdrawing = this.withdrawing.then(() => this.clearRequests(chat));
    return this.withdrawing;
  }

  private async clearRequests(
    chat: BrowserStepScope & { chatId: string },
  ): Promise<void> {
    if (this.uploadAction === 0) return;
    try {
      const rows = await listBotApprovalsInDaemon({ chat });
      if (rows === null)
        throw new Error("The stopped upload's request couldn't be read.");
      for (const row of rows)
        if (row.state === 'pending') await this.decline(chat, row);
    } catch (error) {
      reportMainAppError(error, {
        source: 'workflow_browser_step_stopped_upload',
      });
    }
  }

  private async decline(
    chat: BrowserStepScope & { chatId: string },
    row: BotApprovalRow,
  ): Promise<void> {
    await this.record({
      event: 'withdrawn',
      action: this.uploadAction,
      type: 'browser.upload_files',
    });
    const answered = await answerBotApprovalInDaemon(
      {
        approvalId: row.approvalId,
        expectedRevision: row.revision,
        decision: 'declined',
      },
      chat,
    );
    if (
      answered.kind === 'unavailable' ||
      answered.kind === 'outcome_unknown' ||
      answered.kind === 'changed' ||
      answered.kind === 'not_eligible'
    )
      throw new Error(
        `The stopped upload's request couldn't be cleared: ${answered.kind}`,
      );
  }

  private async signInNeededMessage(
    chat: BrowserStepScope & { chatId: string },
    url: string,
  ): Promise<string> {
    const site = URL.canParse(url) ? new URL(url).host : 'The site';
    if (botIdForProjectId(chat.projectId) === null)
      return `${site} needs you to log in. Open it in this task's browser and log in.`;
    const recorded = await recordBotSignInNeeded(
      chat,
      url,
      this.caller.pipelineName?.trim() || 'Untitled workflow',
    );
    return recorded.kind === 'recorded'
      ? `${site} needs you to log in. A needs-login item is on this Bot's page. Log in there.`
      : `${site} needs you to log in. Open it in this Bot's browser and log in.`;
  }

  private async run(): Promise<PipelineHostActionResult> {
    const { inputs, caller, artifactsDir } = this;
    const actions = parseDeclaredActions(inputs);
    await this.assertApproved();
    const { scope, workspace } = await resolveHome(
      caller,
      this.deps.assertTargetOwner,
    );
    this.historyDir = await browserStepHistoryDir(artifactsDir, caller);
    const history = await readBrowserStepJournal(this.historyDir);
    refuseRepeat(history);
    const service = getBrowserService();
    if (service === null)
      throw new PipelineHostRefusal(
        'target_not_ready',
        "The in-app browser isn't ready yet. Try again.",
      );
    const { signal } = this.stop;
    const key = digestOf(caller.idempotencyKey);
    const chat = {
      ...scope,
      chatId: workflowBrowserRunChatId(
        caller.executionId,
        key.slice(0, 16),
        withdrawnUploads(history),
      ),
    };
    const { profileId, release } = await this.profileTurn(() =>
      service.workflowTabProfile(scope),
    );
    let releaseApprovals: () => void = () => undefined;
    try {
      await this.assertApproved();
      releaseApprovals = this.hostApprovals(chat, workspace);
      await appendBrowserStepJournal(artifactsDir, {
        event: 'step',
        jobId: caller.jobId,
      });
      const result = await runBrowserStepPage({
        actions,
        sites: inputs.sites,
        signedOutUrl: inputs.signedOutUrl,
        signedOutLocator: inputs.signedOutLocator,
        service,
        runtime: {
          ...chat,
          approvalChat: chat,
          cwd: workspace,
          getWindow: () => null,
          interfacePort: windowAgentInterfacePort(() => null),
          mayOpenExternal: () => false,
          pipelineExecutionId: caller.executionId,
        },
        dispatch: dispatchWorkflowBrowserAction,
        profileId,
        actionKey: `wf-${key.slice(0, 32)}`,
        artifactsDir,
        signal,
        record: (entry) => this.record(entry),
        onUploadStart: (action, checks) => {
          this.uploadAction = action;
          this.staysSignedIn = checks.staysSignedIn;
          this.staysOnSites = checks.staysOnSites;
          this.uploadHeld = false;
          this.upload = 'open';
        },
        uploadHeld: () => this.uploadHeld,
        endUpload: () => {
          const sent = this.upload === 'sent';
          this.upload = 'ended';
          return sent ? 'sent' : 'not_sent';
        },
        uploadVerdict: () => this.verdict,
        beforeAction: async () => {
          if (!(await this.mayGoOn()) || (await this.isStopping()))
            throw stopped();
        },
        stopping: () => signal.aborted || this.runs.some(isPipelineCancelAsked),
        stoppedByDeadline: () => this.deadline ?? Promise.resolve(false),
        signInNeeded: (url) => this.signInNeededMessage(chat, url),
      });
      return result.status === 'failure' && this.unapproved !== undefined
        ? {
            ...result,
            failureReason: 'approval_required',
            error: this.unapproved,
          }
        : result;
    } finally {
      release();
      releaseApprovals();
      await this.withdrawRequests(chat);
    }
  }

  private async profileTurn(
    currentProfile: () => Promise<string>,
  ): Promise<{ profileId: string; release: () => void }> {
    let profileId = await currentProfile();
    try {
      for (;;) {
        const release = await takeProfileTurn(profileId, this.stop.signal);
        const now = await currentProfile().catch((error: unknown) => {
          release();
          throw error;
        });
        if (now === profileId) return { profileId, release };
        release();
        profileId = now;
      }
    } catch (error) {
      if (this.deadline !== null && (await this.deadline))
        throw new PipelineHostRefusal('target_not_ready', PROFILE_BUSY_MESSAGE);
      throw error;
    }
  }
}

const liveOperations = new Map<string, BrowserStepOperation>();
const liveChats = new Map<string, BrowserStepOperation>();

function forgetOperation(
  key: string,
  chatId: string,
  operation: BrowserStepOperation,
): void {
  if (liveOperations.get(key) === operation) liveOperations.delete(key);
  if (liveChats.get(chatId) === operation) liveChats.delete(chatId);
}

export function isBrowserStepLive(chatId: string): boolean {
  const executionId = workflowBrowserExecutionId(chatId);
  const stepKey = workflowBrowserStepKey(chatId);
  return (
    executionId !== null &&
    stepKey !== null &&
    liveChats.has(workflowBrowserRunChatId(executionId, stepKey))
  );
}

export async function runBrowserActionsHostAction(
  inputs: BrowserActionsInputs,
  caller: PipelineHostActionCaller,
  deps: BrowserStepDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls | undefined,
): Promise<PipelineHostRunResult> {
  if (!controls) throw new Error('browser-actions needs execution controls');
  if (!caller.idempotencyKey)
    throw new Error('browser-actions needs an idempotency key');
  if (signal.aborted) throw stopped();
  const key = caller.idempotencyKey;
  const chatId = workflowBrowserRunChatId(
    caller.executionId,
    digestOf(key).slice(0, 16),
  );
  let operation = liveOperations.get(key);
  while (operation?.isStopped()) {
    await operation.ended;
    forgetOperation(key, chatId, operation);
    if (signal.aborted) throw stopped();
    operation = liveOperations.get(key);
  }
  if (!operation) {
    const created: BrowserStepOperation = new BrowserStepOperation(
      inputs,
      caller,
      deps,
      controls.artifactsDir,
      () => forgetOperation(key, chatId, created),
    );
    liveOperations.set(key, created);
    operation = created;
  } else if (operation.fingerprint !== digestOf(JSON.stringify(inputs)))
    throw new PipelineHostRefusal(
      'authorization_conflict',
      'This step already ran with different inputs',
    );
  const live = operation;
  liveChats.set(chatId, live);
  const forget = (): void => forgetOperation(key, chatId, live);
  controls.registerTimeoutFinalizer(() => live.finalizeOnDeadline());
  try {
    const result = await live.attach(signal);
    if (result.status !== 'paused') forget();
    return result;
  } catch (error) {
    if (!signal.aborted) forget();
    else live.result.then(forget, forget);
    throw error;
  }
}
