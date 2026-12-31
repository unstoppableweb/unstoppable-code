import { useSyncExternalStore } from 'react';
import { CoreRuntimeManifestGetResultSchema } from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CanopyCoreRelayApi } from '../../../shared/canopy-core-relay';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

let served: ReadonlySet<string> = new Set();
let details: ReadonlyMap<string, readonly string[]> = new Map();
let state: 'idle' | 'loading' | 'loaded' | 'failed' = 'idle';
let generation = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function forget(next: 'idle' | 'failed'): void {
  served = new Set();
  details = new Map();
  state = next;
  notify();
}

function defaultRelay(): CanopyCoreRelayApi | undefined {
  return typeof window === 'undefined' ? undefined : window.canopyCore;
}

export function loadWebCoreServedOperations(
  relay: () => CanopyCoreRelayApi | undefined = defaultRelay,
): void {
  if (state !== 'idle') return;
  const api = relay();
  if (api === undefined) return;
  state = 'loading';
  const started = generation;
  void api
    .invoke({
      kind: 'request',
      method: 'core.runtime.manifest.get',
      params: {},
      authority: 'web-core',
    })
    .then((reply) => {
      if (started !== generation) return;
      const parsed = reply.ok
        ? CoreRuntimeManifestGetResultSchema.safeParse(reply.value)
        : null;
      if (!parsed?.success) {
        forget('failed');
        return;
      }
      const available = parsed.data.operations.filter(
        (operation) => operation.available,
      );
      served = new Set(available.map((operation) => operation.name));
      details = new Map(
        available.flatMap((operation) =>
          operation.details === undefined
            ? []
            : [[operation.name, operation.details] as const],
        ),
      );
      state = 'loaded';
      notify();
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
      if (started === generation) forget('failed');
    });
}

export function retryWebCoreServedOperations(
  relay: () => CanopyCoreRelayApi | undefined = defaultRelay,
): void {
  if (state !== 'failed') return;
  generation += 1;
  state = 'idle';
  loadWebCoreServedOperations(relay);
  notify();
}

export function readWebCoreServedOperationsOnline(
  relay: () => CanopyCoreRelayApi | undefined = defaultRelay,
): void {
  retryWebCoreServedOperations(relay);
  loadWebCoreServedOperations(relay);
}

export function webCoreServedOperationsFailed(): boolean {
  return state === 'failed';
}

export function webCoreServes(name: string): boolean {
  return served.has(name);
}

export function webCoreServedOperationsKnown(): boolean {
  return state === 'loaded';
}

export function webCoreServesCost(): boolean {
  return (
    webCoreServes('core.cost.scope.get') && webCoreServes('core.cost.chat.get')
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function webCoreServesSessionBreakdown(): boolean {
  return (
    webCoreServesCost() &&
    (details.get('core.cost.chat.get') ?? []).includes('full')
  );
}

export function webCoreServesTaskDelete(): boolean {
  return webCoreServes('core.chat.delete');
}

export function useWebCoreServesCost(): boolean {
  return useSyncExternalStore(subscribe, webCoreServesCost, () => false);
}

export function useWebCoreServesTaskDelete(): boolean {
  return useSyncExternalStore(subscribe, webCoreServesTaskDelete, () => false);
}

export function webCoreServesDelegationPages(): boolean {
  return (
    webCoreServes('core.chat.transcript.page') &&
    (details.get('core.chat.transcript.page') ?? []).includes('delegation')
  );
}

const DELEGATION_STOP_OPERATIONS = [
  'core.managedDelegation.list',
  'core.managedDelegation.get',
  'core.managedDelegation.stop',
  'core.managedDelegation.stopAll',
] as const;

export function webCoreServesDelegationStop(): boolean {
  return DELEGATION_STOP_OPERATIONS.every((name) => webCoreServes(name));
}

export function webCoreServesSubagentPanels(): boolean {
  return webCoreServesDelegationPages() && webCoreServesDelegationStop();
}

export function useWebCoreServedOperationsFailed(): boolean {
  return useSyncExternalStore(
    subscribe,
    webCoreServedOperationsFailed,
    () => false,
  );
}

export function useWebCoreServedOperationsKnown(): boolean {
  return useSyncExternalStore(
    subscribe,
    webCoreServedOperationsKnown,
    () => false,
  );
}

export function useWebCoreServesDelegationStop(): boolean {
  return useSyncExternalStore(
    subscribe,
    webCoreServesDelegationStop,
    () => false,
  );
}

export function webCoreServesChatFork(): boolean {
  return webCoreServes('core.chat.fork');
}

export function useWebCoreServesChatFork(): boolean {
  return useSyncExternalStore(subscribe, webCoreServesChatFork, () => false);
}

export function resetWebCoreServedOperations(): void {
  generation += 1;
  forget('idle');
}

let accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
useWorkspaceContextStore.subscribe((current) => {
  if (current.accountEpoch === accountEpoch) return;
  accountEpoch = current.accountEpoch;
  resetWebCoreServedOperations();
});
