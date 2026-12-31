import type {
  FilePreviewRequest,
  FilePreviewResponse,
} from '@canopy/desktop-shared/types';

export const FILE_PREVIEW_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];

async function mayAskAgain(error: unknown): Promise<boolean> {
  const failure = await import('@/lib/ipc-operation-failure').then(
    ({ resolveIpcOperationFailure }) => resolveIpcOperationFailure(error),
    () => undefined,
  );
  return failure?.retry.kind === 'same_request';
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export async function readFilePreviewWithRetry(
  request: FilePreviewRequest,
  signal: AbortSignal,
  onWaiting?: () => void,
): Promise<FilePreviewResponse> {
  for (let attempt = 0; ; attempt += 1) {
    const askedAt = performance.now();
    try {
      return await window.api.readFilePreview(request);
    } catch (error) {
      const delayMs = FILE_PREVIEW_RETRY_DELAYS_MS[attempt];
      if (
        delayMs === undefined ||
        signal.aborted ||
        !(await mayAskAgain(error))
      )
        throw error;
      onWaiting?.();
      await pause(Math.max(0, delayMs - (performance.now() - askedAt)), signal);
      if (signal.aborted) throw error;
    }
  }
}
