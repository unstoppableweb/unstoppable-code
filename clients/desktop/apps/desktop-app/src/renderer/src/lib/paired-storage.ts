import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

/**
 * Whether a renderer storage key names a paired computer's chat or task
 * (CAN-8042): a qualified id, or a `projectId/worktreeId` scope key that
 * starts with one. Such state stays in memory and is never persisted, so
 * nothing of one account's paired chats outlives a restart into another's.
 */
export function namesPairedComputer(key: string): boolean {
  const slash = key.indexOf('/');
  return isPairedComputerId(slash < 0 ? key : key.slice(0, slash));
}
