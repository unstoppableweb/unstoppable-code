/**
 * How long a paired window's call waits for the other computer (CAN-8536).
 * A host that stays connected but never answers would otherwise hold the
 * call, and the window's hold on that computer, for good; a dropped session
 * already rejects. The clock pauses while a session is suspended. Only paired
 * windows use these: other surfaces keep no deadline.
 */
export const PAIRED_WRITE_DEADLINE_MS = 30_000;
/** Every other paired call, so a new channel can't go without one. */
export const PAIRED_READ_DEADLINE_MS = 60_000;

/**
 * Calls that carry their deadline to the host, which refuses one that
 * expired in transit before any handler runs (CAN-9276). Others keep only
 * this computer's deadline: a write the relay held through an outage still
 * runs when it resumes.
 */
export const PAIRED_EXPIRY_CHANNELS: ReadonlySet<string> = new Set([
  'terminal:task-spawn',
]);

/**
 * Terminal changes, sent only on a session that is open as they are made:
 * main never carries one through a reconnect, after which the window's
 * checks no longer describe the session it would go on (CAN-9439).
 */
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

/**
 * A paired window's call deadline, or null for a send: one that timed out
 * must wait to be confirmed rather than invite a second send, which is
 * CAN-8536's second part.
 */
export function pairedInvokeDeadlineMs(
  channel: string,
  args: readonly unknown[],
): number | null {
  if (channel === 'chat:command' && isSendCommand(args)) return null;
  return PAIRED_WRITE_CHANNELS.has(channel)
    ? PAIRED_WRITE_DEADLINE_MS
    : PAIRED_READ_DEADLINE_MS;
}
