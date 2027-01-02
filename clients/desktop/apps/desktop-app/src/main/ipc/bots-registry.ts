import type { IpcMainInvokeEvent } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { BotListResult, BotRecord } from '@canopy/protocol/canopy-core';
import {
  BOT_ARCHIVE_SHARE_REFUSALS,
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
import { isBotsExperimentEnabled } from '../bots/gate';
import { onBotModesRolloutChanged } from '../bots/bot-modes-rollout';
import {
  forwardBotRegistryChanges,
  onBotModeChanged,
  onBotMonitorsWritten,
  onBotUpdatesChanged,
  onBotSignInsChanged,
  onBotWorkWritten,
} from '../bots/registry-change-events';
import { onHeldStartsChanged } from '../bots/bot-held-starts';
import { onBotPausesChanged } from '../bots/bot-pause';
import { subscribeDaemonBotEvents } from '../lib/daemon-bots-route';
import { sendToAllWindows } from '../lib/window-send';
import { DiscoveryError } from '../project-discovery/errors';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

const BOTS_READ_GRANT = BOT_GRANTS.read;

function remoteBotRecord(bot: BotRecord): BotRecord {
  return bot.glyph.kind === 'image'
    ? { ...bot, glyph: { kind: 'default' } }
    : bot;
}

function refusesOneBot(error: unknown): boolean {
  if (error instanceof CanopyOperationError)
    return (
      error.payload.kind === 'failed_precondition' ||
      error.payload.kind === 'not_found' ||
      error.payload.kind === 'conflict'
    );
  return error instanceof DiscoveryError && error.code === 'not_found';
}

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
        if (!refusesOneBot(error)) {
          if (error instanceof CanopyOperationError) throw error;
          logMainProcessWarn('Could not check Bots for Remote Control.', {
            error: error instanceof Error ? error.message : String(error),
          });
          throw new Error("Bots aren't available right now. Try again.");
        }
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
    if (error instanceof CanopyOperationError)
      throw new Error(error.payload.message);
    throw error;
  }
}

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

const ARCHIVE_IN_PROGRESS_MESSAGE =
  'This Bot is being archived. Try again when it finishes.';

const UNAVAILABLE_REPLY: RemoteBotArchiveReply = {
  ok: false,
  reason: 'unavailable',
  message: null,
};

function botArchiveRefusal(error: unknown): RemoteBotArchiveReply {
  if (!(error instanceof CanopyOperationError)) {
    logMainProcessWarn('A Bot archive over Remote Control failed.', {
      error: error instanceof Error ? error.message : String(error),
    });
    return UNAVAILABLE_REPLY;
  }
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
    onCommitted: (listener): (() => void) => {
      const stops = [
        subscribeDaemonBotEvents(() => listener()),
        onBotMonitorsWritten(listener),
        onBotUpdatesChanged(listener),
        onBotWorkWritten(listener),
        onBotSignInsChanged(listener),
        onHeldStartsChanged(listener),
        onBotPausesChanged(listener),
        onBotModeChanged(listener),
        onBotModesRolloutChanged(listener),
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
