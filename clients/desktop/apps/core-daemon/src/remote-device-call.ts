import {
  canopyCancelledError,
  canopyDeadlineExceededError,
} from '@canopy/core-runtime';

export interface RemoteDeviceCallLimit {
  readonly signal?: AbortSignal;
  readonly metadata?: { readonly deadlineAt?: string };
}

export type RemoteDeviceFrameSink = (
  frame: unknown,
  access?: AbortSignal,
) => void;

export function refuseIfOver({
  signal,
  metadata,
}: RemoteDeviceCallLimit): void {
  if (signal?.aborted) throw canopyCancelledError();
  const deadlineAt = metadata?.deadlineAt;
  if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
    throw canopyDeadlineExceededError();
}

export function whenOver(
  { signal, metadata }: RemoteDeviceCallLimit,
  leave: (error: Error) => void,
): () => void {
  const deadlineAt = metadata?.deadlineAt;
  const over = AbortSignal.any([
    ...(signal ? [signal] : []),
    ...(deadlineAt === undefined
      ? []
      : [
          AbortSignal.timeout(Math.max(0, Date.parse(deadlineAt) - Date.now())),
        ]),
  ]);
  const end = (): void =>
    leave(
      signal?.aborted ? canopyCancelledError() : canopyDeadlineExceededError(),
    );
  if (over.aborted) end();
  else over.addEventListener('abort', end, { once: true });
  return () => over.removeEventListener('abort', end);
}

export function untilOver<T>(
  call: RemoteDeviceCallLimit,
  work: Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const stay = whenOver(call, reject);
    work.finally(stay).then(resolve, reject);
  });
}
