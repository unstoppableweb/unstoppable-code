/**
 * Fix flagged Bot instruction lines for sharing (CAN-10030): the route of
 * this computer's own app windows. The daemon request is built in `bots/share-fix.ts`,
 * loaded on first use.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; the channel is `blocked` for Remote Control.
 * - A request with no lines only checks that a model can be used: it sends
 *   nothing, and neither starts nor stops a window's run.
 * - One fix per window: a new one aborts the window's previous one, and so
 *   does closing the window. The whole run ends at a bound.
 * - Replies carry a reason code, never text; logs carry the outcome only,
 *   never the instructions or what the model wrote.
 */
import type { IpcMainInvokeEvent } from 'electron';
import {
  BotShareFixRequestSchema,
  botShareFixableLines,
  botShareFixProposals,
  type BotShareFixResponse,
} from '@canopy/protocol/bots';
import { BotIdSchema } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ShareFixModelCall } from '../bots/share-fix';
import { registerIpcHandler } from './register';
import {
  helperFailureOf,
  runWindowHelper,
  type WindowHelperRun,
} from './window-helper-run';

/** The whole fix, retries included, ends at this bound. */
export const BOT_SHARE_FIX_TIMEOUT_MS = 60_000;

const customBotId = BotIdSchema.refine((id) => id !== APP_ADVISOR_BOT_ID);

export interface BotShareFixDependencies {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  readonly isEnabled: () => boolean;
  /** Whether a model can be used; sends nothing. Tests replace it. */
  readonly check?: (
    signal: AbortSignal,
  ) => Promise<'available' | 'policy_blocked'>;
  /** The Bot's instructions and their revision. Tests replace it. */
  readonly read?: (
    botId: BotId,
  ) => Promise<{ readonly content: string; readonly revision: string }>;
  /** The model call. Tests replace it with a fake model. */
  readonly call?: ShareFixModelCall;
  readonly timeoutMs?: number;
}

/**
 * Rules F1 and F2: reads the Bot's instructions itself, sends only the
 * requested lines `botShareFixableLines` allows, and returns the checked
 * proposals with the revision it read. Nothing left to fix sends nothing.
 */
export async function proposeShareFixes(
  botId: BotId,
  requested: readonly number[],
  abortController: AbortController,
  read: NonNullable<BotShareFixDependencies['read']>,
  call: ShareFixModelCall,
): Promise<BotShareFixResponse> {
  const { content, revision } = await read(botId);
  const fixable = botShareFixableLines(content);
  const sent = [...new Set(requested)].filter((line) => fixable.has(line));
  if (sent.length === 0) return { ok: false, reason: 'nothing_to_fix' };
  const lines = content.split(/\r\n|\r|\n/);
  const replies = await call(
    sent.map((line) => ({ id: line, text: lines[line - 1] ?? '' })),
    abortController,
  );
  if (replies === 'policy_blocked')
    return { ok: false, reason: 'policy_blocked' };
  return {
    ok: true,
    revision,
    proposals: botShareFixProposals(content, sent, replies),
  };
}

const FAILURE_LOG = 'Bot share fix failed';

export function createBotShareFixHandler(
  dependencies: BotShareFixDependencies,
): (
  event: IpcMainInvokeEvent,
  request: unknown,
) => Promise<BotShareFixResponse> {
  const runs = new Map<number, WindowHelperRun>();
  const check =
    dependencies.check ??
    (async (signal: AbortSignal): Promise<'available' | 'policy_blocked'> =>
      (await import('../bots/share-fix')).checkShareFixModel(signal));
  const read =
    dependencies.read ??
    (async (
      botId: BotId,
    ): Promise<{ readonly content: string; readonly revision: string }> =>
      (await import('../bots/bot-services-runtime')).readBotInstructions(
        botId,
      ));
  const call: ShareFixModelCall =
    dependencies.call ??
    (async (lines, controller) =>
      (await import('../bots/share-fix')).callShareFixModel(lines, controller));
  const timeoutMs = dependencies.timeoutMs ?? BOT_SHARE_FIX_TIMEOUT_MS;

  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('Bot fixes run only in this computer’s app window.');
    const parsed = BotShareFixRequestSchema.safeParse(request);
    const botId = customBotId.safeParse(parsed.data?.botId);
    if (!parsed.success || !botId.success)
      throw new Error('Invalid Bot fix request.');
    if (!dependencies.isEnabled()) throw new Error("Bots aren't available.");
    if (parsed.data.lines.length === 0) {
      // The check is bounded too, and never touches the window's run.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve('timeout');
        }, timeoutMs);
      });
      try {
        const available = await Promise.race([check(controller.signal), late]);
        return available === 'available'
          ? { ok: true, revision: '', proposals: [] }
          : { ok: false, reason: available };
      } catch (error) {
        return { ok: false, reason: helperFailureOf(error, FAILURE_LOG) };
      } finally {
        clearTimeout(timer);
      }
    }
    const outcome = await runWindowHelper(
      runs,
      event,
      { controller: new AbortController(), cancelled: false },
      timeoutMs,
      FAILURE_LOG,
      (controller) =>
        proposeShareFixes(
          botId.data,
          parsed.data.lines,
          controller,
          read,
          call,
        ),
      { settleOnAbort: true },
    );
    return typeof outcome === 'string'
      ? { ok: false, reason: outcome }
      : outcome.value;
  };
}

export function registerBotShareFixHandler(
  dependencies: BotShareFixDependencies,
): void {
  const handler = createBotShareFixHandler(dependencies);
  registerIpcHandler<[unknown], BotShareFixResponse>(
    IPC_CHANNELS.botsShareFixLines,
    (event, request) => handler(event, request),
  );
}
