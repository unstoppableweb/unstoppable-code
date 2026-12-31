import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  isWebCoreCoworkOnline,
  subscribeWebCoreCoworkDirectory,
} from '@/lib/cowork-directory';

export interface WebCoreDescription {
  readonly principalId: string | null;
  readonly schemaRevisions: Readonly<Record<string, number>>;
}

let description: WebCoreDescription | null = null;
let generation = 0;
let following = false;
const listeners = new Set<() => void>();

function isDescription(value: unknown): value is WebCoreDescription {
  if (typeof value !== 'object' || value === null) return false;
  const principalId: unknown = Reflect.get(value, 'principalId');
  const revisions: unknown = Reflect.get(value, 'schemaRevisions');
  return (
    (principalId === null || typeof principalId === 'string') &&
    typeof revisions === 'object' &&
    revisions !== null
  );
}

function settle(next: WebCoreDescription | null): void {
  if (next === description) return;
  description = next;
  for (const listener of [...listeners]) listener();
}

async function describeConnection(): Promise<void> {
  const relay = typeof window === 'undefined' ? undefined : window.canopyCore;
  if (relay === undefined) return;
  const asked = ++generation;
  const reply = await relay.invoke({ kind: 'describe', authority: 'web-core' });
  if (asked !== generation || !isWebCoreCoworkOnline()) return;
  settle(reply.ok && isDescription(reply.value) ? reply.value : null);
}

function refresh(): void {
  if (!isWebCoreCoworkOnline()) {
    generation += 1;
    settle(null);
    return;
  }
  void describeConnection().catch((error: unknown) => {
    settle(null);
    reportClientAppError(error);
  });
}

export function followWebCoreDescription(): void {
  if (following) return;
  following = true;
  let online = isWebCoreCoworkOnline();
  subscribeWebCoreCoworkDirectory(() => {
    const now = isWebCoreCoworkOnline();
    if (now === online) return;
    online = now;
    refresh();
  });
  refresh();
}

export function webCoreDescription(): WebCoreDescription | null {
  followWebCoreDescription();
  return description;
}

export function webCoreAdvertises(method: string, revision: number): boolean {
  const advertised: unknown =
    webCoreDescription()?.schemaRevisions[method] ?? undefined;
  return typeof advertised === 'number' && advertised >= revision;
}

export function subscribeWebCoreDescription(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetWebCoreDescription(): void {
  generation += 1;
  settle(null);
}
