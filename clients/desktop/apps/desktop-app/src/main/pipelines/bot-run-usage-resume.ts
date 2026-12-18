// A Bot workflow run paused on a native usage limit resumes once its
// provider clears (CAN-9815 slice 2).
//
// The CAN-9814 lock emits `provider-clear` when a provider's limit releases.
// Each clear, and one pass after startup (the lock's `restore` can drop a
// saved limit, after an account change while the app was closed, without
// emitting), reads the paused root runs from disk and resumes each Bot run
// blocked only by native usage limits whose providers all read clear.
//
// At most once per pause: a pause's reason ids are fresh per pause, and the
// resume service resumes only ids still current in the stored or active
// state (`allowStaleNoop`); the executor's save of the resumed state is the
// commit. This module makes no usage reads.
//
// CAN-10055: the same passes also resume, once, a run a Bot or a Bot's
// routine started that a clean quit paused. Its rules and ledger live in
// `bot-run-restart-resume.ts`, loaded on first use (`restart.claim`).
// CAN-10059: each pass then gives a Bot or Orchestrator chat a clean quit
// interrupted its one Continue (`restart.chats`); CAN-10390 adds a chat in a
// task a Bot created.

import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  getProviderUsageLockState,
  subscribeProviderClear,
  whenProviderUsageLockStarted,
  type UsageLockProvider,
} from '../agents/provider-usage-lock';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { writeFileAtomically } from '../lib/atomic-file';
import { getDataDir } from '../lib/paths';
import type * as RestartResume from './bot-run-restart-resume';
import { nativeUsageLimitProvider } from './pipeline-quota-latch';
import type {
  ResumePipelineExecutionFromMainRequest,
  ResumePipelineExecutionFromMainResult,
} from './pipeline-resume-service';

/** What starts a pass: one provider's clear, or the startup pass (`any`). */
export type BotRunResumeTrigger = UsageLockProvider | 'any';

function isBotRun(state: ExecutionState): boolean {
  const origin = state.agent_origin?.projectId;
  if (origin !== undefined && isBotProjectId(origin)) return true;
  return state.project_id !== undefined && isBotProjectId(state.project_id);
}

/**
 * The reason ids to resume for a paused root run, or null when it is not
 * eligible (rule E). Eligible: a Bot run with no other kind of pause, whose
 * every reason is a native usage limit (rule N) detected by `now` and not
 * suppressed, naming the triggering provider (any for `any`), with every
 * provider it names reading clear now.
 */
export function botRunUsageResumeReasonIds(
  state: ExecutionState,
  trigger: BotRunResumeTrigger,
  isClear: (provider: UsageLockProvider) => boolean,
  now: number,
): string[] | null {
  if (!isBotRun(state)) return null;
  if (state.shutdown_checkpoint || state.authentication_pause) return null;
  if (state.pending_pauses.length > 0) return null;
  if (state.status_reasons.length === 0) return null;
  const providers = new Set<UsageLockProvider>();
  for (const reason of state.status_reasons) {
    const provider = nativeUsageLimitProvider(reason);
    if (provider === null || reason.auto_resume_suppressed) return null;
    const detectedAt = Date.parse(reason.detected_at);
    if (!Number.isFinite(detectedAt) || detectedAt > now) return null;
    providers.add(provider);
  }
  if (trigger !== 'any' && !providers.has(trigger)) return null;
  for (const provider of providers) if (!isClear(provider)) return null;
  return state.status_reasons.map((reason) => reason.id);
}

export interface BotRunUsageResumeDeps {
  subscribeProviderClear: (
    listener: (event: { provider: UsageLockProvider }) => void,
  ) => () => void;
  isClear: (provider: UsageLockProvider) => boolean;
  /** Settles when the lock has restored its saved schedule; see W. */
  whenLockStarted: () => Promise<void> | undefined;
  listPausedExecutions: () => Promise<ExecutionState[]>;
  resume: (
    request: ResumePipelineExecutionFromMainRequest,
  ) => Promise<ResumePipelineExecutionFromMainResult>;
  getWindow: () => BrowserWindow | null;
  now: () => number;
  info: (message: string, context?: unknown) => void;
  warn: (message: string, context?: unknown) => void;
  /**
   * CAN-10055: the ids of a clean quit's pause of a Bot-started run, claimed
   * before the resume, or null; throws when it could not claim. Absent, no
   * restart resume runs.
   */
  restart?: {
    claim: (
      state: ExecutionState,
      trigger: BotRunResumeTrigger,
      isStopped: () => boolean,
    ) => Promise<string[] | null>;
    /** CAN-10059: claims and continues a clean quit's Bot chats. */
    chats?: (
      trigger: BotRunResumeTrigger,
      isStopped: () => boolean,
    ) => Promise<void>;
  };
}

async function runPass(
  deps: BotRunUsageResumeDeps,
  trigger: BotRunResumeTrigger,
  isStopped: () => boolean,
): Promise<void> {
  let paused: ExecutionState[];
  try {
    paused = await deps.listPausedExecutions();
  } catch (error) {
    deps.warn('Bot run usage resume: paused runs unreadable', error);
    return;
  }
  for (const state of paused) {
    // Quit stops a pass between runs; a resume already started finishes.
    if (isStopped()) return;
    // Validate at read time: the lock is read again for every run (rule V).
    let statusReasonIds = botRunUsageResumeReasonIds(
      state,
      trigger,
      deps.isClear,
      deps.now(),
    );
    if (!statusReasonIds && deps.restart)
      try {
        statusReasonIds = await deps.restart.claim(state, trigger, isStopped);
      } catch (error) {
        deps.warn('Bot run restart resume: not claimed', error);
        continue;
      }
    if (!statusReasonIds) continue;
    try {
      const result = await deps.resume({
        executionId: state.id,
        statusReasonIds,
        allowStaleNoop: true,
        replayQuotaLatch: false,
        initiationSource: 'automation',
        getWindow: deps.getWindow,
      });
      deps.info('Bot run usage resume: resumed', {
        executionId: state.id,
        status: result.status,
      });
    } catch (error) {
      deps.warn('Bot run usage resume: resume refused', {
        executionId: state.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Subscribe to provider clears and queue the one startup pass. Passes run one
 * at a time (rule Q); a trigger already queued is joined. Returns the
 * disposer. Call it right after the lock starts (rule W): a release only
 * follows the lock's asynchronous restore or a check, so none is missed, and
 * the startup pass waits for that restore.
 */
export function startBotRunUsageResume(
  deps: BotRunUsageResumeDeps,
): () => void {
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();
  const queued = new Set<BotRunResumeTrigger>();
  const enqueue = (trigger: BotRunResumeTrigger): void => {
    if (stopped || queued.has(trigger)) return;
    queued.add(trigger);
    chain = chain
      .then(async () => {
        queued.delete(trigger);
        if (!stopped) await runPass(deps, trigger, () => stopped);
        // Also when the paused runs were unreadable.
        if (!stopped)
          await deps.restart
            ?.chats?.(trigger, () => stopped)
            .catch((error) =>
              deps.warn('Bot chat restart resume: not claimed', error),
            );
      })
      .catch((error: unknown) => {
        // Keep the chain usable: a later trigger still runs its pass.
        queued.delete(trigger);
        deps.warn('Bot run usage resume: pass failed', error);
      });
  };
  const unsubscribe = deps.subscribeProviderClear((event) =>
    enqueue(event.provider),
  );
  void (deps.whenLockStarted() ?? Promise.resolve()).then(() => enqueue('any'));
  return (): void => {
    stopped = true;
    unsubscribe();
  };
}

/** The app's wiring: main startup, right after `startProviderUsageLock()`. */
export function startAppBotRunUsageResume(
  getWindow: () => BrowserWindow | null,
): () => void {
  const isClear = (provider: UsageLockProvider): boolean =>
    !getProviderUsageLockState(provider).locked;
  const botAvailable = async (projectId?: string | null): Promise<boolean> =>
    !!projectId &&
    (await import('../bots/bot-home'))
      .assertBotTurnHomeAvailable(projectId)
      .then(
        () => true,
        () => false,
      );
  return startBotRunUsageResume({
    subscribeProviderClear,
    isClear,
    whenLockStarted: whenProviderUsageLockStarted,
    // Loaded on first use: the runtime they reach is ready only after
    // startup, and they would otherwise join main's startup import graph.
    listPausedExecutions: async () =>
      (await import('./pipeline-worker-host')).listPausedPipelineExecutions(),
    resume: async (request) =>
      (
        await import('./pipeline-resume-service')
      ).resumePipelineExecutionFromMain(request),
    getWindow,
    now: Date.now,
    info: logMainProcessInfo,
    warn: logMainProcessWarn,
    restart: {
      claim: async (state, trigger, isStopped) => {
        return botRunRestartResume().claimRestartResume(
          {
            ...restartResumeFileIo(),
            isClear,
            // The Bot that started it: its chat's, or its routine's now.
            botAvailable: async ({ initiator }) =>
              botAvailable(
                initiator?.kind === 'automation'
                  ? await (await import('../automations/service'))
                      .getAutomationsService()
                      .readRoutineBotProjectId(initiator.automationId)
                  : initiator && 'chat' in initiator
                    ? initiator.chat?.projectId
                    : undefined,
              ),
          },
          state,
          trigger,
          isStopped,
        );
      },
      // CAN-10059: one Continue through the Bot resume gate's restart
      // binding; a refusal or failure is logged, never retried. CAN-10390:
      // a Bot project's chat or a Bot-created task's (R1), holding the
      // task's slot while it is in flight (R6).
      chats: (trigger, isStopped) =>
        botRunRestartResume()
          .resumeRestartChats(
            {
              ...restartResumeFileIo(),
              isClear,
              botAvailable,
              botOf: async (chat) =>
                (
                  await import('../bots/bot-work-limit')
                ).restartChatBotProjectId(chat),
            },
            trigger,
            isStopped,
            async ({ projectId, worktreeId, chatId, ...restart }) => {
              const task = JSON.stringify([projectId, worktreeId]);
              restartInFlight.set(task, {
                projectId,
                worktreeId,
                until: Infinity,
              });
              const result = await (await import('../ipc/usage-limited-chats'))
                .handleResumeUsageLimitedChats(
                  { targets: [{ projectId, worktreeId, chatId }] },
                  getWindow,
                  { restart },
                )
                .catch((error: unknown) =>
                  error instanceof Error ? error.message : String(error),
                );
              logMainProcessInfo('Bot chat restart resume', {
                chatId,
                result,
              });
              if (typeof result === 'object' && result.resumedCount === 1)
                restartInFlight.set(task, {
                  projectId,
                  worktreeId,
                  until: Date.now() + RESTART_SLOT_GRACE_MS,
                });
              else {
                restartInFlight.delete(task);
                void (
                  await import('../bots/bot-work-limit')
                ).kickBotHeldStarts();
              }
            },
          )
          .finally(() => {
            if (trigger === 'any') restartFirstPassDone = true;
          }),
    },
  });
}

/**
 * CAN-10055: the Bot run restart resume, built as
 * `out/main/bot-run-restart-resume.js` and loaded on its first use (a pass
 * with a paused run, or a clean quit), so it stays out of main's bundle.
 * `check:main-bundle-eviction` refuses a static import of
 * `bot-run-restart-resume.ts` (MAIN_BUNDLE_FORBIDDEN_INPUTS): a second copy
 * would have its own ledger write queue. `require` is synchronous, so two
 * calls can't both start a load; a load that throws keeps nothing.
 */
function isRestartResume(value: unknown): value is typeof RestartResume {
  return (
    typeof value === 'object' &&
    value !== null &&
    'claimRestartResume' in value &&
    typeof value.claimRestartResume === 'function' &&
    'updateRestartResumeLedger' in value &&
    typeof value.updateRestartResumeLedger === 'function' &&
    'resumeRestartChats' in value &&
    typeof value.resumeRestartChats === 'function' &&
    'unclaimedRestartChats' in value &&
    typeof value.unclaimedRestartChats === 'function'
  );
}

let restartResume: typeof RestartResume | undefined;

function botRunRestartResume(): typeof RestartResume {
  if (restartResume) return restartResume;
  const built: unknown = createRequire(__filename)(
    join(__dirname, 'bot-run-restart-resume'),
  );
  if (!isRestartResume(built)) throw new Error('Restart resume unavailable');
  return (restartResume = built);
}

const restartResumeFileIo = (): Pick<
  RestartResume.RestartResumeIo,
  'dataDir' | 'write'
> => ({ dataDir: getDataDir(), write: writeFileAtomically });

/**
 * CAN-10390 R6: an admitted Continue's task reads `interrupted` (settled)
 * until its turn starts; it keeps its slot this long meanwhile.
 */
const RESTART_SLOT_GRACE_MS = 60_000;
interface RestartTask {
  readonly projectId: string;
  readonly worktreeId: string;
}
/** R6: tasks whose Continue is in flight, keyed by task, held until when. */
const restartInFlight = new Map<string, RestartTask & { until: number }>();
/** R6: this launch's startup pass decided every recorded chat. */
let restartFirstPassDone = false;
/**
 * R6 backstop: unclaimed records hold a slot only this soon after main
 * loaded, even if the startup pass never finishes.
 */
const restartRecordsHoldUntil = Date.now() + 10 * 60_000;

/**
 * CAN-10390 R6, read by the Bot work limit's count (main registers it with
 * `setRestartPendingTasks` at startup): the tasks a clean quit
 * interrupted that keep their slot now. Until this launch's startup pass ran
 * (at most ten minutes after main loaded), every unclaimed record; then only
 * Continues in flight or in their grace. An unreadable ledger counts none, so
 * a Bot is never blocked by it.
 */
export async function restartPendingTasks(): Promise<RestartTask[]> {
  let unclaimed: RestartTask[] = [];
  if (!restartFirstPassDone && Date.now() < restartRecordsHoldUntil)
    try {
      unclaimed = await botRunRestartResume().unclaimedRestartChats(
        restartResumeFileIo(),
      );
    } catch (error) {
      logMainProcessWarn('Bot chat restart resume: ledger unreadable', error);
    }
  // Read after the ledger: a claim written meanwhile is in flight by now.
  const now = Date.now();
  const tasks: RestartTask[] = [...unclaimed];
  for (const [key, { until, ...task }] of restartInFlight)
    if (until <= now) restartInFlight.delete(key);
    else tasks.push(task);
  return tasks;
}

/** CAN-10059 C1: this quit's interrupted chats, until its window. */
const quitChats: RestartResume.RestartChat[] = [];

/** The session host's `noteInterruptedBotChats`: held in memory only. */
export function noteInterruptedBotChats(
  entries: readonly {
    projectId: string;
    worktreeId: string;
    chatId: string;
    provider: string;
    detectedAt: number;
    interruptedUserMessageId?: string;
  }[],
): void {
  for (const { interruptedUserMessageId: userMessageId, ...entry } of entries)
    if (userMessageId)
      quitChats.push({
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
        chatId: entry.chatId,
        provider: entry.provider,
        detectedAt: entry.detectedAt,
        userMessageId,
      });
}

/**
 * CAN-10055 R3: records a clean quit's completed run checkpoint window, the
 * pauses the next launch may resume, and (CAN-10059 C1) in the same write
 * its interrupted Bot chats. The quit path calls it only when its
 * `pipeline-recovery` stage completed.
 */
export function recordBotRunCleanQuit(window: [number, number]): Promise<void> {
  return botRunRestartResume().updateRestartResumeLedger(
    restartResumeFileIo(),
    { window, chats: quitChats.splice(0) },
  );
}
