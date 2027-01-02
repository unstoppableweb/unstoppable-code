import type { IpcMainInvokeEvent } from 'electron';
import {
  BotJobSuggestionRequestSchema,
  type BotJobSuggestionResponse,
} from '@canopy/protocol/bots';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { JobSuggestionOutcome } from '../bots/job-suggestion';
import { registerIpcHandler } from './register';
import { runWindowHelper, type WindowHelperRun } from './window-helper-run';

export const BOT_JOB_SUGGESTION_TIMEOUT_MS = 30_000;

export interface BotJobSuggestionDependencies {
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  readonly isEnabled: () => boolean;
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
