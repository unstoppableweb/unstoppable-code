/**
 * Generate a Bot avatar from a description (CAN-9946): the routes of this
 * computer's own app windows. The daemon request is built in
 * `bots/avatar-generation.ts`, loaded on first use.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; both channels are `blocked` for Remote Control.
 * - One generation per window: a new request aborts the window's previous
 *   one, Cancel aborts it, and so does closing the window.
 * - Replies carry a reason code, never text; logs carry the outcome only,
 *   never the description or the SVG.
 */
import type { IpcMainInvokeEvent } from 'electron';
import {
  BotAvatarCancelRequestSchema,
  BotAvatarGenerateRequestSchema,
  type BotAvatarGenerateResponse,
} from '@canopy/protocol/bot-avatar-generation';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { AvatarHelperOutcome } from '../bots/avatar-generation';
import { registerIpcHandler } from './register';
import { runWindowHelper, type WindowHelperRun } from './window-helper-run';

/** The whole generation, retries included, ends at this bound. */
export const BOT_AVATAR_GENERATE_TIMEOUT_MS = 60_000;

export interface BotAvatarGenerationDependencies {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  readonly isEnabled: () => boolean;
  /** The model call; tests replace it. */
  readonly generate?: (
    description: string,
    abortController: AbortController,
  ) => Promise<AvatarHelperOutcome>;
  readonly timeoutMs?: number;
}

interface Run extends WindowHelperRun {
  readonly requestId: string;
}

export interface BotAvatarGenerationHandlers {
  readonly generate: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotAvatarGenerateResponse>;
  readonly cancel: (event: IpcMainInvokeEvent, request: unknown) => void;
}

export function createBotAvatarGenerationHandlers(
  dependencies: BotAvatarGenerationDependencies,
): BotAvatarGenerationHandlers {
  const runs = new Map<number, Run>();
  const generateSvg =
    dependencies.generate ??
    (async (
      description: string,
      controller: AbortController,
    ): Promise<AvatarHelperOutcome> =>
      (await import('../bots/avatar-generation')).runAvatarHelper(
        description,
        controller,
      ));
  const timeoutMs = dependencies.timeoutMs ?? BOT_AVATAR_GENERATE_TIMEOUT_MS;
  const admit = (event: IpcMainInvokeEvent): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Bot avatars generate only in this computer’s app window.',
      );
  };

  const generate: BotAvatarGenerationHandlers['generate'] = async (
    event,
    request,
  ) => {
    admit(event);
    const parsed = BotAvatarGenerateRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot avatar request.');
    if (!dependencies.isEnabled()) throw new Error("Bots aren't available.");
    const outcome = await runWindowHelper(
      runs,
      event,
      {
        requestId: parsed.data.requestId,
        controller: new AbortController(),
        cancelled: false,
      },
      timeoutMs,
      'Bot avatar generation failed',
      (controller) => generateSvg(parsed.data.description, controller),
      { settleOnAbort: true },
    );
    if (typeof outcome === 'string') return { ok: false, reason: outcome };
    return typeof outcome.value === 'string'
      ? { ok: false, reason: outcome.value }
      : { ok: true, svg: outcome.value.svg };
  };

  const cancel: BotAvatarGenerationHandlers['cancel'] = (event, request) => {
    admit(event);
    const parsed = BotAvatarCancelRequestSchema.safeParse(request);
    if (!parsed.success) return;
    const run = runs.get(event.sender.id);
    if (run?.requestId !== parsed.data.requestId) return;
    run.cancelled = true;
    run.controller.abort();
  };

  return { generate, cancel };
}

export function registerBotAvatarGenerationHandlers(
  dependencies: BotAvatarGenerationDependencies,
): void {
  const handlers = createBotAvatarGenerationHandlers(dependencies);
  registerIpcHandler<[unknown], BotAvatarGenerateResponse>(
    IPC_CHANNELS.botsGenerateAvatar,
    (event, request) => handlers.generate(event, request),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.botsGenerateAvatarCancel,
    (event, request) => handlers.cancel(event, request),
  );
}
