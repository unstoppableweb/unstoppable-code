export function createOfficeWorker(): Worker {
  return new Worker(new URL('./office-parse.worker.ts', import.meta.url), {
    type: 'module',
  });
}
