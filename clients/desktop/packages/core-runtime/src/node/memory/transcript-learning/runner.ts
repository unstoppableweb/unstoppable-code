import { Worker } from 'node:worker_threads';
import {
  ChatLearningWorkerRequestSchema,
  ChatLearningWorkerResultSchema,
  CHAT_LEARNING_WORKER_TIMEOUT_MS,
  type ChatLearningWorkerRequest,
  type ChatLearningWorkerResult,
} from './protocol';

export type ChatLearningWorkerRunner = (
  request: ChatLearningWorkerRequest,
  signal: AbortSignal,
) => Promise<ChatLearningWorkerResult>;

/** One bounded thread at a time; never queue transcript work or fall back to main. */
export function createChatLearningWorkerRunner(
  resolveWorkerScriptPath: () => string,
): ChatLearningWorkerRunner {
  let active = false;
  const err = (detail: string): Error =>
    new Error(`Chat learning worker ${detail}`);
  return function runChatLearningWorker(
    request: ChatLearningWorkerRequest,
    signal: AbortSignal,
  ): Promise<ChatLearningWorkerResult> {
    if (active || signal.aborted) {
      return Promise.reject(err('unavailable'));
    }
    const parsed = ChatLearningWorkerRequestSchema.safeParse(request);
    if (!parsed.success) {
      return Promise.reject(err('request invalid'));
    }
    active = true;
    return new Promise((resolve, reject) => {
      let worker: Worker | undefined;
      let settled = false;
      const finish = (
        error?: Error,
        result?: ChatLearningWorkerResult,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const release = (): void => {
          active = false;
          if (error) reject(error);
          else if (result) resolve(result);
          else reject(err('returned no result'));
        };
        // The canonical host still owns the borrowed FD. Stop every read before
        // resolving, so its owner can safely close it even on abort/deadline.
        if (worker) void worker.terminate().then(release, release);
        else release();
      };
      const abort = (): void => finish(err('cancelled'));
      const deadline = Date.now() + CHAT_LEARNING_WORKER_TIMEOUT_MS;
      const timer = setTimeout(
        () => finish(err('timed out')),
        CHAT_LEARNING_WORKER_TIMEOUT_MS,
      );
      signal.addEventListener('abort', abort, { once: true });
      try {
        worker = new Worker(resolveWorkerScriptPath(), {
          workerData: { request: parsed.data, deadline },
          resourceLimits: { maxOldGenerationSizeMb: 256 },
        });
        worker.once('error', () => finish(err('failed')));
        worker.once('exit', () => finish(err('exited without a result')));
        worker.once('message', (message: unknown) => {
          const result = ChatLearningWorkerResultSchema.safeParse(message);
          if (Date.now() >= deadline || signal.aborted || !result.success) {
            finish(err('result invalid'));
          } else {
            finish(undefined, result.data);
          }
        });
        if (signal.aborted) abort();
      } catch {
        finish(err('could not start'));
      }
    });
  };
}
