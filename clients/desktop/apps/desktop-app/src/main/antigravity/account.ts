import { type AntigravityAccountSnapshot } from '@canopy/protocol/remote-control/shell';
import type { ModelRegistrySnapshot } from '@canopy/desktop-shared/types';

type GoogleSignIn = NonNullable<ModelRegistrySnapshot['antigravitySignIn']>;
let signIn: GoogleSignIn = 'unknown';
type Discovery = ModelRegistrySnapshot['antigravityDiscovery'];
let discovery: Discovery;

export function peekAntigravityDiscovery(): Discovery {
  return discovery;
}

export function setAntigravityDiscovery(result: Discovery): void {
  discovery = result;
}

export function peekAntigravitySignIn(): GoogleSignIn {
  return signIn;
}

export function setAntigravitySignIn(state: GoogleSignIn): void {
  signIn = state;
}

let snapshot: AntigravityAccountSnapshot | undefined;
const listeners = new Set<() => void>();

export function peekAntigravityAccount():
  | AntigravityAccountSnapshot
  | undefined {
  return snapshot ? { ...snapshot } : undefined;
}

function displayKey(value: AntigravityAccountSnapshot | undefined): string {
  if (!value) return 'none';
  return value.status === 'ready'
    ? `ready:${value.planLabel ?? ''}`
    : 'unavailable';
}

export function setAntigravityAccount(
  next: AntigravityAccountSnapshot | undefined,
): void {
  const changed = displayKey(snapshot) !== displayKey(next);
  if (!changed) return;
  snapshot = next;
  for (const listener of Array.from(listeners)) listener();
}

export function onAntigravityAccountChanged(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
