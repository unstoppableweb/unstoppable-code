import { useSyncExternalStore } from 'react';
import {
  AGENT_CONVERSATION_CAPABILITIES_HEADER,
  SECRET_REQUESTS_CAPABILITY,
} from '@/lib/cloud/agent-secret-wire';

/*
 * Whether this browser answers agent secret requests in cloud chats: a
 * signed-in person can, a guest can't (the server decides and hands it to
 * the chat page). While it is on, a request shows its form; while it is
 * off, a request that still arrives shows locked. Each send announces
 * `secret_requests` either way: the server forwards it to Agentic Core only
 * for a signed-in sender.
 */

let enabled = false;
const listeners = new Set<() => void>();

export function setBrowserAgentSecretRequests(on: boolean): void {
  if (enabled === on) return;
  enabled = on;
  for (const listener of [...listeners]) listener();
}

export function browserAgentSecretRequestsEnabled(): boolean {
  return enabled;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useBrowserAgentSecretRequests(): boolean {
  return useSyncExternalStore(
    subscribe,
    browserAgentSecretRequestsEnabled,
    () => false,
  );
}

const ANNOUNCED: Readonly<Record<string, string>> = {
  [AGENT_CONVERSATION_CAPABILITIES_HEADER]: SECRET_REQUESTS_CAPABILITY,
};

/** The capability header every send carries. */
export function secretRequestCapabilityHeaders(): Readonly<
  Record<string, string>
> {
  return ANNOUNCED;
}
