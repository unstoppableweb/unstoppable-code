import { useSyncExternalStore } from 'react';
import {
  AGENT_CONVERSATION_CAPABILITIES_HEADER,
  SECRET_REQUESTS_CAPABILITY,
} from '@/lib/cloud/agent-secret-wire';

/*
 * Whether this browser answers agent secret requests in cloud chats
 * (`canopy-shared-agent-secret-requests`, evaluated by the server for the
 * signed-in person and handed to the chat page). While it is on, each send
 * announces `secret_requests` so Agentic Core may offer the agent its
 * secret tools, and a request shows its form; while it is off, nothing is
 * announced and a request that still arrives shows locked.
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

/** The capability header a send carries while the feature is on. */
export function secretRequestCapabilityHeaders(): Readonly<
  Record<string, string>
> {
  return enabled ? ANNOUNCED : {};
}
