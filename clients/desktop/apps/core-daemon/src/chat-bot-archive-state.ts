/**
 * A Bot's archive state as the daemon chat host reads it (CAN-9909 8-C D5a,
 * Ruling 09:03 OQ-10): the daemon's own Bot registry store, read only.
 */
import {
  botArchiveLifecycle,
  readBotRegistryLoadState,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { BotId } from '@canopy/protocol/chat-targets';

/**
 * `active`, `archiving` and `archived` are the stored archive lifecycle.
 * `deleted` is a tombstoned Bot. `unreadable` is everything else: a registry
 * that cannot be read or is from a newer build, a read that throws, and a Bot
 * with no record (unknown, purged, or behind a registry that turned
 * unreadable after a good load). Callers refuse every state but `active`
 * (OQ-11).
 */
export type DaemonChatBotArchiveState =
  | 'active'
  | 'archiving'
  | 'archived'
  | 'deleted'
  | 'unreadable';

/** Reads one Bot's archive state; never rejects. */
export type DaemonChatBotArchiveStates = (
  botId: BotId,
) => Promise<DaemonChatBotArchiveState>;

/**
 * The archive state reader over the daemon's Bot registry `store`. Each read
 * reloads the file when another writer changed it, and never writes.
 */
export function createDaemonChatBotArchiveStates(
  store: BotRegistryStore,
): DaemonChatBotArchiveStates {
  return async (botId) => {
    try {
      const { status, record } = await readBotRegistryLoadState(store, botId, {
        readOnly: true,
      });
      if (status === 'unreadable' || status === 'unsupported' || !record)
        return 'unreadable';
      return record.deletedAt === null
        ? botArchiveLifecycle(record)
        : 'deleted';
    } catch {
      return 'unreadable';
    }
  };
}
