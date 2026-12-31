import {
  BINARY_PREVIEW_REQUEST_TIMEOUT_MS,
  type BinaryPreviewDefect,
  type BinaryPreviewRefusalCode,
  type BinaryPreviewRequestBody,
  type BinaryPreviewResponse,
  type BinaryPreviewResult,
} from './binary-preview-protocol';

export type BinaryPreviewFailureReason =
  | 'refused'
  | 'worker-defect'
  | 'worker-error'
  | 'timeout'
  | 'aborted';

export class BinaryPreviewError extends Error {
  readonly reason: BinaryPreviewFailureReason;
  readonly refusal: BinaryPreviewRefusalCode | null;
  readonly failure: BinaryPreviewDefect | undefined;

  constructor(
    reason: BinaryPreviewFailureReason,
    refusal: BinaryPreviewRefusalCode | null = null,
    failure?: BinaryPreviewDefect,
  ) {
    super(`Binary preview ${reason}${refusal ? `: ${refusal}` : ''}.`);
    this.name = 'BinaryPreviewError';
    this.reason = reason;
    this.refusal = refusal;
    this.failure = failure;
  }
}

const REFUSAL_CODES: ReadonlySet<string> = new Set<BinaryPreviewRefusalCode>([
  'not-sqlite',
  'not-archive',
  'damaged',
  'too-large',
  'unsupported',
  'unavailable',
]);

function isRefusalCode(value: unknown): value is BinaryPreviewRefusalCode {
  return typeof value === 'string' && REFUSAL_CODES.has(value);
}

export function isBinaryPreviewDefect(error: unknown): boolean {
  return (
    error instanceof BinaryPreviewError &&
    (error.reason === 'worker-defect' || error.reason === 'worker-error')
  );
}

function isBinaryPreviewResponse(
  value: unknown,
): value is BinaryPreviewResponse {
  if (typeof value !== 'object' || value === null) return false;
  const id: unknown = Reflect.get(value, 'id');
  const ok: unknown = Reflect.get(value, 'ok');
  if (typeof id !== 'number' || typeof ok !== 'boolean') return false;
  if (ok) {
    const result: unknown = Reflect.get(value, 'result');
    return typeof result === 'object' && result !== null;
  }
  const defect: unknown = Reflect.get(value, 'defect');
  return typeof defect === 'object' && defect !== null;
}

interface Pending {
  resolve: (result: BinaryPreviewResult) => void;
  reject: (error: BinaryPreviewError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface BinaryPreviewSession {
  request(
    body: BinaryPreviewRequestBody,
    signal?: AbortSignal,
  ): Promise<BinaryPreviewResult>;
  dispose(): void;
}

export function createBinaryPreviewSession(
  createWorker: () => Worker,
  timeoutMs: number = BINARY_PREVIEW_REQUEST_TIMEOUT_MS,
): BinaryPreviewSession {
  let worker: Worker | null = null;
  let ended: BinaryPreviewError | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();

  const end = (error: BinaryPreviewError): void => {
    if (ended !== null) return;
    ended = error;
    if (worker !== null) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    }
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const settle = (response: BinaryPreviewResponse): void => {
    const entry = pending.get(response.id);
    if (entry === undefined) return;
    pending.delete(response.id);
    clearTimeout(entry.timer);
    if (response.ok) entry.resolve(response.result);
    else if (isRefusalCode(response.refusal))
      entry.reject(new BinaryPreviewError('refused', response.refusal));
    else
      entry.reject(
        new BinaryPreviewError('worker-defect', null, response.defect),
      );
  };

  const start = (): Worker => {
    if (worker !== null) return worker;
    const created = createWorker();
    created.onmessage = (event: MessageEvent<unknown>): void => {
      const data = event.data;
      if (isBinaryPreviewResponse(data)) settle(data);
      else end(new BinaryPreviewError('worker-error'));
    };
    created.onerror = (): void => end(new BinaryPreviewError('worker-error'));
    created.onmessageerror = (): void =>
      end(new BinaryPreviewError('worker-error'));
    worker = created;
    return created;
  };

  return {
    request(body, signal) {
      if (ended !== null) return Promise.reject(ended);
      if (signal?.aborted)
        return Promise.reject(new BinaryPreviewError('aborted'));
      let active: Worker;
      try {
        active = start();
      } catch {
        end(new BinaryPreviewError('worker-error'));
        return Promise.reject(new BinaryPreviewError('worker-error'));
      }
      const id = nextId++;
      return new Promise<BinaryPreviewResult>((resolve, reject) => {
        const timer = setTimeout(
          () => end(new BinaryPreviewError('timeout')),
          timeoutMs,
        );
        pending.set(id, { resolve, reject, timer });
        signal?.addEventListener(
          'abort',
          () => {
            const entry = pending.get(id);
            if (entry === undefined) return;
            const settled = (): void => undefined;
            entry.resolve = settled;
            entry.reject = settled;
            reject(new BinaryPreviewError('aborted'));
          },
          { once: true },
        );
        try {
          if (body.type === 'open') {
            const bytes = body.bytes.slice(0);
            active.postMessage({ ...body, bytes, id }, [bytes]);
          } else active.postMessage({ ...body, id });
        } catch {
          end(new BinaryPreviewError('worker-error'));
        }
      });
    },
    dispose() {
      end(new BinaryPreviewError('aborted'));
    },
  };
}
