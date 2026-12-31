import type { ChatStateChangedEvent } from '@canopy/desktop-shared/types';
import type { CanopyStreamItem } from '@canopy/protocol/canopy-core';

export type ChatEventsItem = CanopyStreamItem<'core.chat.events'>;

const LEGACY_CHANGE_TYPES: Readonly<
  Record<ChatStateChangedEvent['changes'][number]['type'], true>
> = {
  'archive.read_state_changed': true,
  'archive.removed': true,
  'archive.upserted': true,
  'chat.initiated': true,
  'delegation.card_state_updated': true,
  'message.removed': true,
  'messages.omitted': true,
  'messages.replaced': true,
  'message.upserted': true,
  'pending_question.removed': true,
  'pending_question.upserted': true,
  'runtime.patched': true,
  'tab.active_changed': true,
  'tab.metadata_patched': true,
  'tab.order_changed': true,
  'tab.removed': true,
  'tab.upserted': true,
  'transcript.updated': true,
};

const isLegacyChangeType = (
  type: unknown,
): type is keyof typeof LEGACY_CHANGE_TYPES =>
  typeof type === 'string' &&
  Object.prototype.hasOwnProperty.call(LEGACY_CHANGE_TYPES, type);

export function isLegacyChatEvent(
  item: ChatEventsItem,
): item is ChatEventsItem & ChatStateChangedEvent {
  return (
    item.schemaVersion === 1 &&
    item.eventId.length > 0 &&
    item.projectId.length > 0 &&
    item.worktreeId.length > 0 &&
    Number.isSafeInteger(item.baseRevision) &&
    Number.isSafeInteger(item.revision) &&
    item.revision > item.baseRevision &&
    item.changes.length > 0 &&
    item.changes.every((change) => isLegacyChangeType(change.type))
  );
}
