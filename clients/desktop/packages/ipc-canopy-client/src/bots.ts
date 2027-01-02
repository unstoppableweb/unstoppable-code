import type {
  BotsArchiveFailureReason,
  BotsArchiveProgress,
  BotsArchiveResult,
  BotsClient,
  BotsSnapshot,
  BotsWriteResult,
  ConnectionStatusEvent,
  Unsubscribe,
} from '@canopy/app-core';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotRecord } from '@canopy/protocol/canopy-core/core/bots/record';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { BotOperationErrorDetailsSchema } from '@canopy/protocol/canopy-core/core/bots/operations';
import {
  RemoteBotArchiveProgressReplySchema,
  RemoteBotArchiveReplySchema,
  RemoteBotListReplySchema,
  type RemoteListedBot,
} from '@canopy/protocol/remote-control/bot-archive';
import { RemoteSuggestedBotsReplySchema } from '@canopy/protocol/remote-control/suggested-bots';
import { RemoteBotTriggersReadReplySchema } from '@canopy/protocol/remote-control/bot-triggers-read';
import { RemoteBotSchedulesReadReplySchema } from '@canopy/protocol/remote-control/bot-schedules-read';
import { RemoteBotWorkReadReplySchema } from '@canopy/protocol/remote-control/bot-work-read';
import { RemoteBotModeReadReplySchema } from '@canopy/protocol/remote-control/bot-mode-read';
import {
  RemoteBotSignInsAnswerReplySchema,
  RemoteBotSignInsReadReplySchema,
} from '@canopy/protocol/remote-control/bot-sign-ins';
import { REMOTE_IPC_CHANNELS as C } from '@canopy/protocol/remote-control/channels';
import {
  RemoteIpcChannelUnauthorizedError,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

type HostSupport = () => 'supported' | 'unsupported' | 'unknown';

export interface ChannelBotsClientDeps {
  readonly botsSupport: HostSupport;
  readonly botsArchiveSupport?: HostSupport;
  readonly suggestedBotsSupported?: () => boolean;
  readonly botTriggersSupported?: () => boolean;
  readonly botSchedulesSupported?: () => boolean;
  readonly botWorkSupported?: () => boolean;
  readonly botModeSupported?: () => boolean;
  readonly botSignInsSupported?: () => boolean;
  readonly subscribeConnectionStatus?: (
    handler: (event: ConnectionStatusEvent) => void,
  ) => Unsubscribe;
}

const KnownReasonSchema = BotOperationErrorDetailsSchema.shape.reason;
function knownArchiveReason(reason: string): BotsArchiveFailureReason | null {
  if (reason === 'sharing_not_stopped' || reason === 'share_unconfirmed')
    return reason;
  const known = KnownReasonSchema.safeParse(reason);
  return known.success ? known.data : null;
}

function botWithPicture({ imageUrl, ...bot }: RemoteListedBot): BotRecord {
  if (imageUrl === undefined || bot.glyph.kind !== 'default') return bot;
  const glyph: BotGlyph = { kind: 'default', imageUrl };
  return { ...bot, glyph };
}

const BOTS_CHANGED_GROUP_MS = 500;

const UNAVAILABLE_WRITE: BotsWriteResult = { ok: false, reason: 'unavailable' };
const UNAVAILABLE_ARCHIVE: BotsArchiveResult = {
  ok: false,
  reason: 'unavailable',
  message: null,
};

export function createChannelBotsClient(
  channels: ChannelClient,
  deps: ChannelBotsClientDeps,
): BotsClient {
  let lastKnown: readonly BotRecord[] | null = null;

  const currentStatus = (): RemoteControlConnectionStatus | null => {
    const subscribe = deps.subscribeConnectionStatus;
    if (subscribe === undefined) return 'active';
    let status: RemoteControlConnectionStatus | null = null;
    const unsubscribe = subscribe((event) => {
      status = event.status;
    });
    unsubscribe();
    return status;
  };

  const readOnly = (): BotsSnapshot =>
    lastKnown === null
      ? { status: 'unavailable' }
      : { status: 'ready', bots: lastKnown, writable: false };
  const readFailed = (): BotsSnapshot =>
    lastKnown === null
      ? { status: 'failed' }
      : { status: 'ready', bots: lastKnown, writable: false, stale: true };

  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const unsettledArchives = new Set<string>();
  const archiveServed = (): boolean =>
    deps.botsSupport() === 'supported' &&
    deps.botsArchiveSupport?.() === 'supported';

  const archiveWrite = async (
    channel: typeof C.botsArchive | typeof C.botsUnarchive,
    botId: string,
  ): Promise<BotsArchiveResult> => {
    if (!archiveServed()) return UNAVAILABLE_ARCHIVE;
    let reply: unknown;
    try {
      reply = await channels.invoke(channel, anyReply(), { botId });
    } catch (error) {
      if (error instanceof RemoteIpcChannelUnauthorizedError)
        return UNAVAILABLE_ARCHIVE;
      if (channel === C.botsArchive) unsettledArchives.add(botId);
      notify();
      return { ok: false, reason: 'offline', message: null };
    }
    if (channel === C.botsArchive) unsettledArchives.delete(botId);
    notify();
    const parsed = RemoteBotArchiveReplySchema.safeParse(reply);
    if (!parsed.success) return UNAVAILABLE_ARCHIVE;
    if (parsed.data.ok) return { ok: true, bot: parsed.data.bot };
    const reason = knownArchiveReason(parsed.data.reason) ?? 'unavailable';
    return {
      ok: false,
      reason,
      message:
        reason === 'archive_incomplete' ||
        reason === 'archive_in_progress' ||
        reason === 'sharing_not_stopped' ||
        reason === 'share_unconfirmed'
          ? parsed.data.message
          : null,
    };
  };

  const suggestedBotsSupported = deps.suggestedBotsSupported;
  const subscribeSuggestedBots = (listener: () => void): Unsubscribe => {
    let previous: RemoteControlConnectionStatus | null = null;
    let primed = false;
    const unsubscribe = deps.subscribeConnectionStatus?.((event) => {
      const changed = event.status !== previous;
      previous = event.status;
      if (primed && changed) listener();
    });
    primed = true;
    const stopCue =
      suggestedBotsSupported === undefined
        ? undefined
        : channels.listen(
            C.organizationSuggestedBotsChanged,
            anyReply(),
            listener,
          );
    return (): void => {
      unsubscribe?.();
      stopCue?.();
    };
  };
  const suggestions: Pick<
    BotsClient,
    'suggestedBots' | 'subscribeSuggestedBots'
  > =
    suggestedBotsSupported === undefined
      ? {}
      : {
          subscribeSuggestedBots,
          suggestedBots: async (request) => {
            const status = currentStatus();
            if (
              (status !== null && status !== 'active') ||
              !suggestedBotsSupported()
            )
              return null;
            try {
              const parsed = RemoteSuggestedBotsReplySchema.safeParse(
                await channels.invoke(
                  C.organizationSuggestedBotsList,
                  anyReply(),
                  request,
                ),
              );
              return parsed.success ? parsed.data.bots : null;
            } catch {
              return null;
            }
          },
        };

  const botTriggersSupported = deps.botTriggersSupported;
  const triggers: Pick<BotsClient, 'botTriggers'> =
    botTriggersSupported === undefined
      ? {}
      : {
          botTriggers: async (botId) => {
            const status = currentStatus();
            if (status !== null && status !== 'active') return null;
            if (!botTriggersSupported()) return { status: 'unsupported' };
            try {
              const parsed = RemoteBotTriggersReadReplySchema.safeParse(
                await channels.invoke(C.botsTriggersRead, anyReply(), {
                  botId,
                }),
              );
              return parsed.success ? parsed.data : null;
            } catch {
              return null;
            }
          },
        };

  const botSchedulesSupported = deps.botSchedulesSupported;
  const schedules: Pick<BotsClient, 'botSchedules'> =
    botSchedulesSupported === undefined
      ? {}
      : {
          botSchedules: async (botId) => {
            const status = currentStatus();
            if (status !== null && status !== 'active') return null;
            if (!botSchedulesSupported()) return { status: 'unsupported' };
            try {
              const parsed = RemoteBotSchedulesReadReplySchema.safeParse(
                await channels.invoke(C.botsSchedulesRead, anyReply(), {
                  botId,
                }),
              );
              return parsed.success ? parsed.data : null;
            } catch {
              return null;
            }
          },
        };

  const botWorkSupported = deps.botWorkSupported;
  const work: Pick<BotsClient, 'botWork'> =
    botWorkSupported === undefined
      ? {}
      : {
          botWork: async (botId) => {
            const status = currentStatus();
            if (status !== null && status !== 'active') return null;
            if (!botWorkSupported()) return { status: 'unsupported' };
            try {
              const parsed = RemoteBotWorkReadReplySchema.safeParse(
                await channels.invoke(C.botWorkRead, anyReply(), { botId }),
              );
              return parsed.success && parsed.data.status === 'ok'
                ? {
                    status: 'ok',
                    items: parsed.data.items,
                    checkIns: parsed.data.checkIns,
                    ...(parsed.data.decisionWaits === undefined
                      ? {}
                      : { decisionWaits: parsed.data.decisionWaits }),
                  }
                : null;
            } catch {
              return null;
            }
          },
        };

  const botModeSupported = deps.botModeSupported;
  const mode: Pick<BotsClient, 'botMode'> =
    botModeSupported === undefined
      ? {}
      : {
          botMode: async (botId) => {
            const status = currentStatus();
            if (status !== null && status !== 'active') return null;
            if (!botModeSupported()) return { status: 'unsupported' };
            try {
              const parsed = RemoteBotModeReadReplySchema.safeParse(
                await channels.invoke(C.botModeRead, anyReply(), { botId }),
              );
              return parsed.success ? parsed.data : null;
            } catch {
              return null;
            }
          },
        };

  const botSignInsSupported = deps.botSignInsSupported;
  const signIns: Pick<BotsClient, 'botSignIns' | 'resolveBotSignIn'> =
    botSignInsSupported === undefined
      ? {}
      : {
          botSignIns: async (botId) => {
            const status = currentStatus();
            if (status !== null && status !== 'active') return null;
            if (!botSignInsSupported()) return { status: 'unsupported' };
            try {
              const parsed = RemoteBotSignInsReadReplySchema.safeParse(
                await channels.invoke(C.botSignInsRead, anyReply(), { botId }),
              );
              return parsed.success && parsed.data.status === 'ok'
                ? { status: 'ok', items: parsed.data.items }
                : null;
            } catch {
              return null;
            }
          },
          resolveBotSignIn: async (notice, resolution) => {
            const status = currentStatus();
            if (status !== null && status !== 'active') return 'failed';
            if (!botSignInsSupported()) return 'failed';
            try {
              const parsed = RemoteBotSignInsAnswerReplySchema.safeParse(
                await channels.invoke(C.botSignInsAnswer, anyReply(), {
                  botId: notice.botId,
                  itemId: notice.itemId,
                  resolution,
                }),
              );
              if (!parsed.success) return 'failed';
              const answered = parsed.data.status;
              return answered === 'resolved' || answered === 'not_found'
                ? answered
                : 'failed';
            } catch {
              return 'failed';
            }
          },
        };

  return {
    ...suggestions,
    ...triggers,
    ...schedules,
    ...work,
    ...mode,
    ...signIns,
    list: async (): Promise<BotsSnapshot> => {
      const status = currentStatus();
      if (status !== null && status !== 'active') return readOnly();
      if (deps.botsSupport() !== 'supported') {
        lastKnown = null;
        return { status: 'unavailable' };
      }
      try {
        const parsed = RemoteBotListReplySchema.safeParse(
          await channels.invoke(C.botsList, anyReply()),
        );
        if (!parsed.success) return readFailed();
        const listed = parsed.data.bots.map(botWithPicture);
        lastKnown = listed;
        return {
          status: 'ready',
          bots: listed,
          writable: archiveServed(),
        };
      } catch {
        return readFailed();
      }
    },
    create: () => Promise.resolve(UNAVAILABLE_WRITE),
    update: () => Promise.resolve(UNAVAILABLE_WRITE),
    setPins: () => Promise.resolve(UNAVAILABLE_WRITE),
    updatePlacement: () => Promise.resolve(UNAVAILABLE_WRITE),
    setPlacementPins: () => Promise.resolve(UNAVAILABLE_WRITE),
    delete: () => Promise.resolve(UNAVAILABLE_WRITE),
    archive: (params) => archiveWrite(C.botsArchive, params.botId),
    unarchive: (params) => archiveWrite(C.botsUnarchive, params.botId),
    archiveProgress: async (params): Promise<BotsArchiveProgress> => {
      if (!archiveServed()) return { status: 'unavailable' };
      try {
        const parsed = RemoteBotArchiveProgressReplySchema.safeParse(
          await channels.invoke(C.botsArchiveProgress, anyReply(), {
            botId: params.botId,
          }),
        );
        if (!parsed.success) return { status: 'unavailable' };
        if (parsed.data.steps !== null)
          return { status: 'running', steps: parsed.data.steps };
        if (unsettledArchives.delete(params.botId)) notify();
        return { status: 'idle' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    subscribe: (listener): Unsubscribe => {
      listeners.add(listener);
      const stopSuggestions = subscribeSuggestedBots(listener);
      let grouped: ReturnType<typeof setTimeout> | undefined;
      const stopChanges = channels.listen(C.botsChanged, anyReply(), () => {
        grouped ??= setTimeout(() => {
          grouped = undefined;
          listener();
        }, BOTS_CHANGED_GROUP_MS);
      });
      return (): void => {
        listeners.delete(listener);
        stopSuggestions();
        stopChanges();
        clearTimeout(grouped);
      };
    },
  };
}
