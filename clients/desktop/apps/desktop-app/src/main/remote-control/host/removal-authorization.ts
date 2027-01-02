import { assertSidebarChangeAuthorized } from '../../services/chat-dispatch-authorization';
import {
  listGoneRemoteBridgeIds,
  remoteBridgeCommitGuard,
} from './bridge-window';

export function remoteBridgeRemovalCheck(sender: {
  id: number;
}): (() => void) | undefined {
  const canCommit =
    remoteBridgeCommitGuard(sender) ??
    (listGoneRemoteBridgeIds().includes(sender.id)
      ? (): boolean => false
      : undefined);
  return canCommit && ((): void => assertSidebarChangeAuthorized(canCommit));
}

export function asyncRemovalCheck(
  assertCanRemove: (() => void) | undefined,
): (() => Promise<void>) | undefined {
  return (
    assertCanRemove &&
    ((): Promise<void> => Promise.resolve().then(assertCanRemove))
  );
}
