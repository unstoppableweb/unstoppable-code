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
import type { BotRecord } from '@canopy/protocol/canopy-core/core/bots/record';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { BotOperationErrorDetailsSchema } from '@canopy/protocol/canopy-core/core/bots/operations';
import {
  RemoteBotArchiveProgressReplySchema,
  RemoteBotArchiveReplySchema,
  RemoteBotListReplySchema,
} from '@canopy/protocol/remote-control/bot-archive';
import { RemoteSuggestedBotsReplySchema } from '@canopy/protocol/remote-control/suggested-bots';
import { RemoteBotTriggersReadReplySchema } from '@canopy/protocol/remote-control/bot-triggers-read';
import { RemoteBotSchedulesReadReplySchema } from '@canopy/protocol/remote-control/bot-schedules-read';
import { RemoteBotWorkReadReplySchema } from '@canopy/protocol/remote-control/bot-work-read';
import { REMOTE_IPC_CHANNELS as C } from '@canopy/protocol/remote-control/channels';
import {
  RemoteIpcChannelUnauthorizedError,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

/** A fact the computer's open session announced, read at call time. */
type HostSupport = () => 'supported' | 'unsupported' | 'unknown';

export interface ChannelBotsClientDeps {
  /** `features.bots`: the computer serves its Bot registry read. */
  readonly botsSupport: HostSupport;
  /**
   * `features.botsArchive` (CAN-8299): the computer serves Archive,
   * Unarchive and the running archive of a custom Bot. Absent: never sent.
   */
  readonly botsArchiveSupport?: HostSupport;
  /**
   * `features.suggestedBots` (CAN-9877): the computer lists the
   * organization's suggested Bots. Absent: `suggestedBots` stays unset.
   */
  readonly suggestedBotsSupported?: () => boolean;
  /**
   * `features.botTriggers` (CAN-10466): the computer serves a custom Bot's
   * triggers, read only. Absent: `botTriggers` stays unset.
   */
  readonly botTriggersSupported?: () => boolean;
  /**
   * `features.botSchedules` (CAN-10512): the computer serves a custom Bot's
   * schedules, read only. Absent: `botSchedules` stays unset.
   */
  readonly botSchedulesSupported?: () => boolean;
  /**
   * `features.botWork`: the computer serves a Bot's work record, read only.
   * Absent: `botWork` stays unset.
   */
  readonly botWorkSupported?: () => boolean;
  readonly subscribeConnectionStatus?: (
    handler: (event: ConnectionStatusEvent) => void,
  ) => Unsubscribe;
}

const KnownReasonSchema = BotOperationErrorDetailsSchema.shape.reason;
/** A refused archive's reason, or null for one this client doesn't know. */
function knownArchiveReason(reason: string): BotsArchiveFailureReason | null {
  // CAN-9988: an archive whose share the computer couldn't stop.
  if (reason === 'sharing_not_stopped' || reason === 'share_unconfirmed')
    return reason;
  const known = KnownReasonSchema.safeParse(reason);
  return known.success ? known.data : null;
}

const UNAVAILABLE_WRITE: BotsWriteResult = { ok: false, reason: 'unavailable' };
const UNAVAILABLE_ARCHIVE: BotsArchiveResult = {
  ok: false,
  reason: 'unavailable',
  message: null,
};

/**
 * The paired computer's Bot registry over Remote Control (CAN-7400,
 * CAN-8299): `bots:list`, and Archive, Unarchive and the running archive of
 * a custom Bot (`bots:archive`, `bots:unarchive`, `bots:archive-progress`).
 *
 * Every call reads the session's announcement first and sends nothing to a
 * computer that did not announce it (or whose session is not open yet): the
 * list answers `unavailable` and Archive and Unarchive answer `unavailable`,
 * so nothing ran. The archive stops all of the Bot's activity on the
 * computer first and archives it only when all of it stopped; a refusal
 * keeps the computer's own sentence. A lost reply is `offline`: the archive
 * may still run there, and its progress read says when it ends.
 *
 * Other registry writes (create, edit, pins, placement, delete) are not
 * served over Remote Control and answer `unavailable` without the transport.
 * `writable` is whether Archive is served. The client carries no capability:
 * a host mounts Bots UI on it. A disconnected list retains its last snapshot
 * read-only; connection changes notify subscribers to re-read.
 */
export function createChannelBotsClient(
  channels: ChannelClient,
  deps: ChannelBotsClientDeps,
): BotsClient {
  let lastKnown: readonly BotRecord[] | null = null;

  /** The link's current status; the port replays it on subscribe. */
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
  // A supported registry whose read failed: the last rows, or the Bots
  // section's failure row when there are none yet.
  // Cached rows are marked stale so the section says the read failed.
  const readFailed = (): BotsSnapshot =>
    lastKnown === null
      ? { status: 'failed' }
      : { status: 'ready', bots: lastKnown, writable: false, stale: true };

  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  /**
   * Bots whose archive outcome is unknown: the reply was lost while the
   * computer may still stop their activity. The progress read that finds the
   * archive over re-reads the snapshot once for every Bots surface.
   */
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
      // Refused before the transport: nothing ran.
      if (error instanceof RemoteIpcChannelUnauthorizedError)
        return UNAVAILABLE_ARCHIVE;
      // The reply was lost: the archive may still run on the computer.
      if (channel === C.botsArchive) unsettledArchives.add(botId);
      notify();
      return { ok: false, reason: 'offline', message: null };
    }
    // The computer answered: the outcome is known. Re-read the snapshot.
    if (channel === C.botsArchive) unsettledArchives.delete(botId);
    notify();
    const parsed = RemoteBotArchiveReplySchema.safeParse(reply);
    if (!parsed.success) return UNAVAILABLE_ARCHIVE;
    if (parsed.data.ok) return { ok: true, bot: parsed.data.bot };
    const reason = knownArchiveReason(parsed.data.reason) ?? 'unavailable';
    // The host's own sentences, rebuilt there from fixed words.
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
  const suggestions: Pick<BotsClient, 'suggestedBots'> =
    suggestedBotsSupported === undefined
      ? {}
      : {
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
  // Read only: no applyBotWork or setBotCheckIns, so the shared panel shows
  // no actions.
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
                  }
                : null;
            } catch {
              return null;
            }
          },
        };

  return {
    ...suggestions,
    ...triggers,
    ...schedules,
    ...work,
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
        lastKnown = parsed.data.bots;
        return {
          status: 'ready',
          bots: parsed.data.bots,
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
        // An archive whose reply was lost has ended: publish where the Bot
        // settled (archived, or active again) to every Bots surface.
        if (unsettledArchives.delete(params.botId)) notify();
        return { status: 'idle' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    subscribe: (listener): Unsubscribe => {
      listeners.add(listener);
      let previous: RemoteControlConnectionStatus | null = null;
      let primed = false;
      const unsubscribe = deps.subscribeConnectionStatus?.((event) => {
        const changed = event.status !== previous;
        previous = event.status;
        if (primed && changed) listener();
      });
      primed = true;
      // An Add on the computer sends this cue too, so the list it changed is
      // read again with the suggestions (CAN-9877).
      const stopCue =
        suggestedBotsSupported === undefined
          ? undefined
          : channels.listen(
              C.organizationSuggestedBotsChanged,
              anyReply(),
              listener,
            );
      return (): void => {
        listeners.delete(listener);
        unsubscribe?.();
        stopCue?.();
      };
    },
  };
}
