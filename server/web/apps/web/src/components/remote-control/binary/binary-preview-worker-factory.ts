export function createBinaryPreviewWorker(): Worker {
  return new Worker(new URL('./binary-preview.worker.ts', import.meta.url), {
    type: 'module',
  });
}
