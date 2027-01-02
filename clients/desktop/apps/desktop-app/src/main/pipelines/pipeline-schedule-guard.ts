import { AsyncLocalStorage } from 'node:async_hooks';

const tails = new Map<string, Promise<void>>();
const held = new AsyncLocalStorage<ReadonlySet<string>>();

export async function withPipelineScheduleGuard<T>(
  pipelineId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const holding = held.getStore();
  if (holding?.has(pipelineId)) return fn();
  const previous = tails.get(pipelineId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  tails.set(pipelineId, tail);
  await previous;
  try {
    return await held.run(new Set([...(holding ?? []), pipelineId]), fn);
  } finally {
    release();
    if (tails.get(pipelineId) === tail) tails.delete(pipelineId);
  }
}
