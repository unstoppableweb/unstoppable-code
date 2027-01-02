export const PAIRED_WRITE_DEADLINE_MS = 30_000;
export const PAIRED_READ_DEADLINE_MS = 60_000;

export const PAIRED_EXPIRY_CHANNELS: ReadonlySet<string> = new Set([
  'terminal:task-spawn',
]);

export const PAIRED_LIVE_ONLY_CHANNELS: ReadonlySet<string> = new Set([
  'terminal:task-spawn',
  'terminal:task-write',
  'terminal:task-resize',
  'terminal:task-kill',
]);

const PAIRED_WRITE_CHANNELS: ReadonlySet<string> = new Set([
  'chat:command',
  'chat:cancel',
  'chat:model-change',
  'approval:respond',
  'approval:dismiss',
  'sidebar-item-groups:create',
  'sidebar-item-groups:update',
  'sidebar-item-groups:ungroup',
  'sidebar-item-groups:move-item',
  'worktree:set-pinned',
  'worktree:set-hidden',
]);

function isSendCommand(args: readonly unknown[]): boolean {
  const envelope = args[0];
  if (typeof envelope !== 'object' || envelope === null) return false;
  const command: unknown = Reflect.get(envelope, 'command');
  return (
    typeof command === 'object' &&
    command !== null &&
    Reflect.get(command, 'type') === 'chat.send_message'
  );
}

export function pairedInvokeDeadlineMs(
  channel: string,
  args: readonly unknown[],
): number | null {
  if (channel === 'chat:command' && isSendCommand(args)) return null;
  return PAIRED_WRITE_CHANNELS.has(channel)
    ? PAIRED_WRITE_DEADLINE_MS
    : PAIRED_READ_DEADLINE_MS;
}
