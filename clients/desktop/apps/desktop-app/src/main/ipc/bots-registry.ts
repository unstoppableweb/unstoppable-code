/**
 * The Bot registry read for Remote Control (CAN-7400, BOTS-12 S2): a
 * compatibility projection over the dispatcher's `core.bots.list`.
 *
 * - A paired browser or desktop reads the visible Bots before it names a
 *   custom Bot in an Orchestrator operation. The host announces the channel
 *   with `features.bots` in its hello.
 * - The call runs as the caller the IPC event resolves to (a bridge's
 *   `remote-device:<deviceId>`), narrowed to the Bots read grant only, so
 *   the channel can never reach a Bots write.
 * - `core.bots.list` keeps its visibility rule: with the Bots experiment off
 *   it answers only the default Bot (`bots/visibility.ts`).
 * - Each listed active custom Bot's Primary is repaired first, through the
 *   same host repair a Bot send runs (`ensureBotPrimaryReady`), so the
 *   record's `primaryChatId` names a real Primary chat. The repair is
 *   idempotent and cached per Primary revision. A Bot it cannot make ready
 *   is left out, so a controller never routes to a Primary the host would
 *   refuse.
 * - An archived Bot is listed as is, without the repair: admission refuses
 *   every effect for it (so the repair would fail once the ready cache is
 *   cold, after a restart), and nothing routes to its Primary. A controller
 *   needs the row to unarchive it and to settle an archive whose reply was
 *   lost (CAN-8299).
 *
 * Archive and Unarchive over Remote Control (CAN-8299, BOTS-56):
 * `bots:archive`, `bots:unarchive` and `bots:archive-progress`, announced
 * with `features.botsArchive`. Compatibility projections over
 * `core.bots.archive`, `.unarchive` and `.archive.progress`. Only the local
 * desktop user and a paired controller through the remote-control bridge
 * reach them, as for an archive recovery review; the call keeps the caller's
 * principal and carries only the Bots archive grant (the progress read, only
 * the Bots read grant). The archive itself stops all of the Bot's activity
 * first and archives it only when all of it stopped. A refusal answers a
 * typed reply with the registry's reason and sentence, never a throw. A
 * step's raw error can name a host path, so the sentence and progress steps
 * carry a fixed reason for it instead (`remoteBotArchiveStep`); the raw error
 * stays in the host log.
 *
 * Image avatars (CAN-9943): a deployed controller's Bot record schema knows
 * no `image` glyph and refuses the whole reply that carries one, so these
 * channels send an image Bot with the default mark (`remoteBotRecord`).
 * Showing images over Remote Control needs a controller capability first.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { BotListResult, BotRecord } from '@canopy/protocol/canopy-core';
import {
  BOT_GRANTS,
  BotOperationErrorDetailsSchema,
} from '@canopy/protocol/canopy-core/core';
import {
  RemoteBotArchiveRequestSchema,
  type RemoteBotArchiveProgressReply,
  type RemoteBotArchiveReply,
  type RemoteBotArchiveRequest,
} from '@canopy/protocol/remote-control/bot-archive';
import {
  describeRemoteBotArchiveIncomplete,
  remoteBotArchiveStep,
} from '../bots/archive';
import { captureLocalBotEffectAdmission } from '../bots/bot-effect-admission';
import { isArchiveRecoveryReviewer } from '../canopy-runtime/archive-recovery-reviewer';
import { BOT_ARCHIVE_SHARE_REFUSALS } from '../canopy-runtime/core-bots-adapter';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  forwardBotRegistryChanges,
  onBotMonitorsWritten,
  onBotUpdatesChanged,
  onBotWorkWritten,
} from '../bots/registry-change-events';
import { onHeldStartsChanged } from '../bots/bot-held-starts';
import { onBotPausesChanged } from '../bots/bot-pause';
import { subscribeDaemonBotEvents } from '../lib/daemon-bots-route';
import { sendToAllWindows } from '../lib/window-send';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

const BOTS_READ_GRANT = BOT_GRANTS.read;

/**
 * A Bot record as Remote Control sends it: an image glyph becomes the
 * default mark, which every deployed controller reads (CAN-9943).
 */
function remoteBotRecord(bot: BotRecord): BotRecord {
  return bot.glyph.kind === 'image'
    ? { ...bot, glyph: { kind: 'default' } }
    : bot;
}

/** The visible Bots, read with the Bots read grant only. */
export async function readBotRegistryForIpc(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  event: IpcMainInvokeEvent,
  resolveCaller: DesktopIpcCallerResolver,
): Promise<BotListResult> {
  const caller = resolveCaller(event);
  const list = (): Promise<BotListResult> =>
    dispatcher.query(
      'core.bots.list',
      {},
      { caller: { ...caller, grants: [BOTS_READ_GRANT] } },
    );
  try {
    const listed = await list();
    const custom = listed.bots.filter(
      (bot) => bot.kind === 'custom' && bot.archive?.state !== 'archived',
    );
    if (custom.length === 0) return { bots: listed.bots.map(remoteBotRecord) };
    // Break the IPC -> provisioning -> chat-state dependency cycle.
    const { ensureBotPrimaryReady } =
      await import('../bots/primary-provisioning');
    const unready = new Set<string>();
    for (const bot of custom) {
      try {
        await ensureBotPrimaryReady(
          bot.botId,
          captureLocalBotEffectAdmission(bot.botId),
        );
      } catch (error) {
        unready.add(bot.botId);
        logMainProcessWarn(
          'Could not repair a Bot Primary for Remote Control.',
          {
            botId: bot.botId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
    // A repair keeps a named Primary's ID, so only a missing one needs the
    // list again to report the Primary the repair assigned.
    const current = custom.some((bot) => bot.primaryChatId === null)
      ? await list()
      : listed;
    return {
      bots: current.bots
        .filter(
          (bot) =>
            bot.kind !== 'custom' ||
            bot.archive?.state === 'archived' ||
            (bot.primaryChatId !== null && !unready.has(bot.botId)),
        )
        .map(remoteBotRecord),
    };
  } catch (error) {
    // IPC carries a message only; the typed payload stays on this side.
    if (error instanceof CanopyOperationError)
      throw new Error(error.payload.message);
    throw error;
  }
}

/**
 * The caller of an archive channel, narrowed to `grant`: the local desktop
 * user or a paired controller through the remote-control bridge, with its own
 * principal. Anything else (the renderer relay, agents, MCP, the remote core
 * session, hosted chat callers) is refused, as for an archive recovery review.
 */
function botArchiveCaller(
  event: IpcMainInvokeEvent,
  resolveCaller: DesktopIpcCallerResolver,
  grant: (typeof BOT_GRANTS)[keyof typeof BOT_GRANTS],
): CanopyCallerDescriptor | null {
  const caller = resolveCaller(event);
  return isArchiveRecoveryReviewer(caller)
    ? { ...caller, grants: [grant] }
    : null;
}

/** The registry's `archive_in_progress` sentence; it names no host detail. */
const ARCHIVE_IN_PROGRESS_MESSAGE =
  'This Bot is being archived. Try again when it finishes.';

const UNAVAILABLE_REPLY: RemoteBotArchiveReply = {
  ok: false,
  reason: 'unavailable',
  message: null,
};

/** A registry refusal as its typed reply; anything else is unavailable. */
function botArchiveRefusal(error: unknown): RemoteBotArchiveReply {
  if (!(error instanceof CanopyOperationError)) {
    logMainProcessWarn('A Bot archive over Remote Control failed.', {
      error: error instanceof Error ? error.message : String(error),
    });
    return UNAVAILABLE_REPLY;
  }
  // CAN-9988: an archive whose share couldn't be stopped, in the same fixed
  // words this computer shows.
  const shareReason =
    error.payload.code === 'core.bots.sharingNotStopped'
      ? 'sharing_not_stopped'
      : error.payload.code === 'core.bots.shareUnconfirmed'
        ? 'share_unconfirmed'
        : null;
  if (shareReason !== null)
    return {
      ok: false,
      reason: shareReason,
      message: BOT_ARCHIVE_SHARE_REFUSALS[shareReason],
    };
  const details = BotOperationErrorDetailsSchema.safeParse(
    error.payload.details,
  );
  if (!details.success) return UNAVAILABLE_REPLY;
  const reason = details.data.reason;
  // Only these carry a sentence written for the person, rebuilt here from
  // fixed wording so a step's raw error never reaches the controller.
  if (reason === 'archive_incomplete') {
    logMainProcessWarn('A Bot archive over Remote Control was incomplete.', {
      error: error.payload.message,
    });
    return {
      ok: false,
      reason,
      message: describeRemoteBotArchiveIncomplete(details.data.steps ?? []),
    };
  }
  if (reason === 'archive_in_progress')
    return { ok: false, reason, message: ARCHIVE_IN_PROGRESS_MESSAGE };
  return { ok: false, reason, message: null };
}

/** Archive or Unarchive one custom Bot for Remote Control (CAN-8299). */
export async function writeBotArchiveForIpc(
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  event: IpcMainInvokeEvent,
  resolveCaller: DesktopIpcCallerResolver,
  method: 'core.bots.archive' | 'core.bots.unarchive',
  request: unknown,
): Promise<RemoteBotArchiveReply> {
  const params = RemoteBotArchiveRequestSchema.safeParse(request);
  if (!params.success)
    return { ok: false, reason: 'invalid_input', message: null };
  const caller = botArchiveCaller(
    event,
    resolveCaller,
    BOT_GRANTS.archiveWrite,
  );
  if (caller === null) return UNAVAILABLE_REPLY;
  try {
    const { bot } =
      method === 'core.bots.archive'
        ? await dispatcher.instruction(method, params.data, { caller })
        : await dispatcher.instruction(method, params.data, { caller });
    return { ok: true, bot: remoteBotRecord(bot) };
  } catch (error) {
    return botArchiveRefusal(error);
  }
}

/** The running archive's steps of one Bot, for Remote Control (CAN-8299). */
export async function readBotArchiveProgressForIpc(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  event: IpcMainInvokeEvent,
  resolveCaller: DesktopIpcCallerResolver,
  request: unknown,
): Promise<RemoteBotArchiveProgressReply> {
  const params = RemoteBotArchiveRequestSchema.safeParse(request);
  if (!params.success) throw new Error('Expected a Bot ID.');
  const caller = botArchiveCaller(event, resolveCaller, BOTS_READ_GRANT);
  if (caller === null) throw new Error('This caller cannot read Bot archives.');
  try {
    const { steps } = await dispatcher.query(
      'core.bots.archive.progress',
      params.data,
      { caller },
    );
    return { steps: steps === null ? null : steps.map(remoteBotArchiveStep) };
  } catch (error) {
    // IPC carries a message only; the typed payload stays on this side.
    if (error instanceof CanopyOperationError)
      throw new Error(error.payload.message);
    throw error;
  }
}

let stopChangeEvents: (() => void) | undefined;

export function registerBotRegistryHandlers(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  stopChangeEvents?.();
  stopChangeEvents = forwardBotRegistryChanges({
    // Registry commits, Bot monitor starts and stops (BOTS-21), shared
    // copies' update states (CAN-9529), held tasks and Work at once
    // (CAN-10290), and Bot pauses (CAN-10682).
    onCommitted: (listener): (() => void) => {
      const stops = [
        subscribeDaemonBotEvents(() => listener()),
        onBotMonitorsWritten(listener),
        onBotUpdatesChanged(listener),
        onBotWorkWritten(listener),
        onHeldStartsChanged(listener),
        onBotPausesChanged(listener),
      ];
      return (): void => {
        for (const stop of stops) stop();
      };
    },
    isEnabled: isBotsExperimentEnabled,
    send: (): void => {
      sendToAllWindows(IPC_CHANNELS.botsChanged);
    },
  });
  registerIpcHandler<[], BotListResult>(IPC_CHANNELS.botsList, (event) =>
    readBotRegistryForIpc(dispatcher, event, resolveCaller),
  );
  registerIpcHandler<[RemoteBotArchiveRequest], RemoteBotArchiveReply>(
    IPC_CHANNELS.botsArchive,
    (event, request) =>
      writeBotArchiveForIpc(
        dispatcher,
        event,
        resolveCaller,
        'core.bots.archive',
        request,
      ),
  );
  registerIpcHandler<[RemoteBotArchiveRequest], RemoteBotArchiveReply>(
    IPC_CHANNELS.botsUnarchive,
    (event, request) =>
      writeBotArchiveForIpc(
        dispatcher,
        event,
        resolveCaller,
        'core.bots.unarchive',
        request,
      ),
  );
  registerIpcHandler<[RemoteBotArchiveRequest], RemoteBotArchiveProgressReply>(
    IPC_CHANNELS.botsArchiveProgress,
    (event, request) =>
      readBotArchiveProgressForIpc(dispatcher, event, resolveCaller, request),
  );
}
