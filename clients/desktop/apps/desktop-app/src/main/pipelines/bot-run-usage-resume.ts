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

export type BotRunResumeTrigger = UsageLockProvider | 'any';

function isBotRun(state: ExecutionState): boolean {
  const origin = state.agent_origin?.projectId;
  if (origin !== undefined && isBotProjectId(origin)) return true;
  return state.project_id !== undefined && isBotProjectId(state.project_id);
}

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
  whenLockStarted: () => Promise<void> | undefined;
  listPausedExecutions: () => Promise<ExecutionState[]>;
  resume: (
    request: ResumePipelineExecutionFromMainRequest,
  ) => Promise<ResumePipelineExecutionFromMainResult>;
  getWindow: () => BrowserWindow | null;
  now: () => number;
  info: (message: string, context?: unknown) => void;
  warn: (message: string, context?: unknown) => void;
  restart?: {
    claim: (
      state: ExecutionState,
      trigger: BotRunResumeTrigger,
      isStopped: () => boolean,
    ) => Promise<string[] | null>;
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
    if (isStopped()) return;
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
        if (!stopped)
          await deps.restart
            ?.chats?.(trigger, () => stopped)
            .catch((error) =>
              deps.warn('Bot chat restart resume: not claimed', error),
            );
      })
      .catch((error: unknown) => {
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
    listPausedExecutions: async () =>
      (await import('./pipeline-worker-host')).listPausedPipelineExecutions(),
    resume: async (request) =>
      (
        await import('./pipeline-resume-service')
      ).resumePipelineExecutionFromMain({ ...request, keepsStarter: true }),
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
            botAvailable: async ({ initiator }) =>
              botAvailable(
                initiator?.kind === 'automation'
                  ? await (
                      await import('../automations/service')
                    )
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
              const result = await (
                await import('../ipc/usage-limited-chats')
              )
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

const RESTART_SLOT_GRACE_MS = 60_000;
interface RestartTask {
  readonly projectId: string;
  readonly worktreeId: string;
}
const restartInFlight = new Map<string, RestartTask & { until: number }>();
let restartFirstPassDone = false;
const restartRecordsHoldUntil = Date.now() + 10 * 60_000;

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
  const now = Date.now();
  const tasks: RestartTask[] = [...unclaimed];
  for (const [key, { until, ...task }] of restartInFlight)
    if (until <= now) restartInFlight.delete(key);
    else tasks.push(task);
  return tasks;
}

const quitChats: RestartResume.RestartChat[] = [];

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

export function recordBotRunCleanQuit(window: [number, number]): Promise<void> {
  return botRunRestartResume().updateRestartResumeLedger(
    restartResumeFileIo(),
    { window, chats: quitChats.splice(0) },
  );
}
