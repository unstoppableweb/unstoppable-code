import type { RemoteControlTodoItem } from '@canopy/protocol/remote-control/shell';

/** Leniently project valid TODO items while ignoring malformed wire entries. */
export function parseRemoteControlTodoItems(
  value: unknown,
): RemoteControlTodoItem[] {
  if (!Array.isArray(value)) return [];
  const items: RemoteControlTodoItem[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const item = entry as Record<string, unknown>;
    const { id, content, status } = item;
    if (
      typeof id === 'string' &&
      id.length > 0 &&
      typeof content === 'string' &&
      content.length > 0 &&
      (status === 'pending' ||
        status === 'in_progress' ||
        status === 'completed')
    ) {
      items.push({ id, content, status });
    }
  }
  return items;
}
