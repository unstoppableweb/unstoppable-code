import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import { isClaudeTurnRunning } from './chat-turn-cancel';

const promptedSessions = new WeakMap<AgentSession, number>();

export function isWakeRunning(session: AgentSession | undefined): boolean {
  return (
    session !== undefined &&
    promptedSessions.has(session) &&
    session.isDisposed?.() !== true &&
    isClaudeTurnRunning(session)
  );
}
