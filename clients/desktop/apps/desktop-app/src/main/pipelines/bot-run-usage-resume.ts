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
// commit. This module writes nothing and makes no usage reads.

import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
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
    const statusReasonIds = botRunUsageResumeReasonIds(
      state,
      trigger,
      deps.isClear,
      deps.now(),
    );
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
  return startBotRunUsageResume({
    subscribeProviderClear,
    isClear: (provider) => !getProviderUsageLockState(provider).locked,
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
  });
}
