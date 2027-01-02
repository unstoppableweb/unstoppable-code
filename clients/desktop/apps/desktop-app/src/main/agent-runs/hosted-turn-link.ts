import { isRecord } from '../lib/type-guards';

function hasWakeOrigin(data: Record<string, unknown>): boolean {
  const { origin } = data;
  return (
    isRecord(origin) &&
    (origin.kind === 'task-notification' || origin.kind === 'peer')
  );
}

export function isWakeEnd(data: Record<string, unknown>): boolean {
  return (
    data.type === 'result' &&
    (typeof data.canopy_wake_turn_id === 'string' ||
      (typeof data.canopy_turn_user_message_id !== 'string' &&
        hasWakeOrigin(data)))
  );
}
