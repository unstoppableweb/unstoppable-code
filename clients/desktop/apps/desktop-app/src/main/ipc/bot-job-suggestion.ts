/**
 * The New Bot setup's typed job, described as a template would (CAN-10625):
 * the route of this computer's own app windows. The model call is in
 * `bots/job-suggestion.ts`, loaded on first use.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; the channel is `blocked` for Remote Control.
 * - One call per window: a new one aborts the window's previous one, and so
 *   does closing the window. The whole call ends at a bound.
 * - Replies carry a reason code or the checked suggestion, never text about
 *   the job; logs carry the outcome only, never the job or the answer.
 * - Nothing is written: the setup only prefills from the reply.
 */
import type { IpcMainInvokeEvent } from 'electron';
import {
  BotJobSuggestionRequestSchema,
  type BotJobSuggestionResponse,
} from '@canopy/protocol/bots';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { JobSuggestionOutcome } from '../bots/job-suggestion';
import { registerIpcHandler } from './register';
import { runWindowHelper, type WindowHelperRun } from './window-helper-run';

/** The whole call, ends at this bound. */
export const BOT_JOB_SUGGESTION_TIMEOUT_MS = 30_000;

export interface BotJobSuggestionDependencies {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  readonly isEnabled: () => boolean;
  /** The model call; tests replace it. */
  readonly suggest?: (
    job: string,
    abortController: AbortController,
  ) => Promise<JobSuggestionOutcome>;
  readonly timeoutMs?: number;
}

export function createBotJobSuggestionHandler(
  dependencies: BotJobSuggestionDependencies,
): (
  event: IpcMainInvokeEvent,
  request: unknown,
) => Promise<BotJobSuggestionResponse> {
  const runs = new Map<number, WindowHelperRun>();
  const suggest =
    dependencies.suggest ??
    (async (
      job: string,
      controller: AbortController,
    ): Promise<JobSuggestionOutcome> =>
      (await import('../bots/job-suggestion')).runJobSuggestionHelper(
        job,
        controller,
      ));
  const timeoutMs = dependencies.timeoutMs ?? BOT_JOB_SUGGESTION_TIMEOUT_MS;

  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('New Bot runs only in this computer’s app window.');
    const parsed = BotJobSuggestionRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid New Bot request.');
    if (!dependencies.isEnabled()) throw new Error("Bots aren't available.");
    const outcome = await runWindowHelper(
      runs,
      event,
      { controller: new AbortController(), cancelled: false },
      timeoutMs,
      'New Bot job suggestion failed',
      (controller) => suggest(parsed.data.job, controller),
      { settleOnAbort: true },
    );
    if (typeof outcome === 'string') return { ok: false, reason: outcome };
    return typeof outcome.value === 'string'
      ? { ok: false, reason: outcome.value }
      : { ok: true, suggestion: outcome.value.suggestion };
  };
}

export function registerBotJobSuggestionHandler(
  dependencies: BotJobSuggestionDependencies,
): void {
  const handler = createBotJobSuggestionHandler(dependencies);
  registerIpcHandler<[unknown], BotJobSuggestionResponse>(
    IPC_CHANNELS.botsSuggestJob,
    (event, request) => handler(event, request),
  );
}
