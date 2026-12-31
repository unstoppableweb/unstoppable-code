import { useSyncExternalStore } from 'react';
import {
  AGENT_CONVERSATION_CAPABILITIES_HEADER,
  SECRET_REQUESTS_CAPABILITY,
} from '@/lib/cloud/agent-secret-wire';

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

export function secretRequestCapabilityHeaders(): Readonly<
  Record<string, string>
> {
  return ANNOUNCED;
}
