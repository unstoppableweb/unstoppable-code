import type {
  AgentSession,
  OwnedTurnState,
} from '@canopy/core-runtime/node/agent/session';
import {
  getSessionKeyOwnership,
  markTurnActive,
  markTurnAwaitingUser,
  markTurnIdle,
  noteSessionMessageQueued,
  recordSessionEvent,
} from './session-manager';

export type { OwnedTurnState };

/** `getSession` is read per call, so it may close over a later declaration. */
export function createOwnedTurnState(
  key: string,
  getSession: () => AgentSession,
): OwnedTurnState {
  const registered = (): boolean =>
    getSessionKeyOwnership(key, getSession()) === 'registered';
  return {
    markTurnActive(userMessageId?: string): void {
      if (registered()) markTurnActive(key, userMessageId);
    },
    markTurnIdle(): void {
      if (registered()) markTurnIdle(key);
    },
    markTurnAwaitingUser(): void {
      if (registered()) markTurnAwaitingUser(key);
    },
    recordSessionEvent(data: unknown): void {
      if (registered()) recordSessionEvent(key, data);
    },
    noteSessionMessageQueued(pendingMessageCount: number): void {
      if (registered()) noteSessionMessageQueued(key, pendingMessageCount);
    },
    ownsKeyResources(): boolean {
      return getSessionKeyOwnership(key, getSession()) !== 'replaced';
    },
  };
}
