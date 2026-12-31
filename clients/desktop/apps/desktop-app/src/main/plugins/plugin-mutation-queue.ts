import { AsyncLocalStorage } from 'node:async_hooks';

import { runDaemonPluginMutation } from '../lib/daemon-plugin-mutation-route';

interface MutationScope {
  active: boolean;
  settled: Set<() => void>;
}
const active = new AsyncLocalStorage<MutationScope | undefined>();

/** One cache document, one mutation queue. A composed operation holds one slot. */
export function runSerializedPluginMutation<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (active.getStore()?.active) return operation();
  return runDaemonPluginMutation(async () => {
    const scope: MutationScope = { active: true, settled: new Set() };
    try {
      return await active.run(scope, operation);
    } finally {
      scope.active = false;
      active.run(undefined, () => {
        for (const callback of scope.settled) callback();
      });
    }
  });
}

/** Detached work must leave even a still-live parent's admission. Never await it from that parent. */
export function enqueueDetachedPluginMutation<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return active.run(undefined, () => runSerializedPluginMutation(operation));
}

export function afterPluginMutationSettled(callback: () => void): void {
  const scope = active.getStore();
  if (scope?.active) scope.settled.add(callback);
  else active.run(undefined, callback);
}
