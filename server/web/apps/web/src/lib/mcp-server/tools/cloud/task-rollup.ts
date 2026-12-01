import type { Activity } from '@canopy/protocol/portable-tasks';
import { rollupTaskActivity } from '../../tasks-activity';
export function managedTaskActivity(
  chats: readonly Activity[],
  setup: 'pending' | 'ready' | 'failed' | null,
): Activity {
  const activity = rollupTaskActivity(chats, { count: 0, paused: 0 }, setup);
  return { ...activity, scheduled: { state: 'idle', count: 0 } };
}
