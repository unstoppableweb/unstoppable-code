import { availableParallelism } from 'node:os';
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from 'node:worker_threads';
import { errnoOf } from '../io-failure';
import { CodeGraphParserRuntime } from '../parser/runtime';
import {
  extractFileJob,
  type FileExtractionJob,
  type FileExtractionResult,
} from './file-extraction';

/**
 * Runs file extraction jobs. Results depend only on each job, so the engine
 * may extract files in any order or thread and still store them in its own
 * deterministic order.
 */
export interface CodeGraphFileExtractor {
  extract(job: FileExtractionJob): Promise<FileExtractionResult>;
  /** How many jobs the engine should keep in flight. */
  readonly parallelism: number;
  close(): Promise<void>;
}

/** Extracts on the calling thread with the engine's own parser runtime. */
export class InProcessFileExtractor implements CodeGraphFileExtractor {
  public readonly parallelism = 1;

  public constructor(private readonly runtime: CodeGraphParserRuntime) {}

  public extract(job: FileExtractionJob): Promise<FileExtractionResult> {
    return extractFileJob(this.runtime, job);
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Where a host's parse workers load from, and how many it may start. */
export interface CodeGraphParseWorkerOptions {
  /**
   * A script that calls {@link serveCodeGraphParseWorkerIfWorkerThread} when
   * loaded on a worker thread: normally the host entry itself.
   */
  scriptPath: string;
  /** Defaults to {@link defaultCodeGraphParseWorkerCount}. */
  count?: number;
}

const PARSE_WORKER_MARKER = 'canopyCodeGraphParseWorker';

/** Old-generation heap per parse worker, in MiB. */
const CODE_GRAPH_PARSE_WORKER_HEAP_MB = 1024;

/** Bounded so concurrent worktree builds cannot exhaust memory. */
export function defaultCodeGraphParseWorkerCount(): number {
  return Math.max(1, Math.min(8, availableParallelism() - 1));
}

interface ParseWorkerData {
  [PARSE_WORKER_MARKER]: true;
  resourcesDir: string;
}

function isParseWorkerData(value: unknown): value is ParseWorkerData {
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, PARSE_WORKER_MARKER) === true &&
    typeof Reflect.get(value, 'resourcesDir') === 'string'
  );
}

interface ParseRequest {
  id: number;
  job: FileExtractionJob;
}

function isParseRequest(value: unknown): value is ParseRequest {
  if (typeof value !== 'object' || value === null) return false;
  const job: unknown = Reflect.get(value, 'job');
  const kind: unknown =
    typeof job === 'object' && job !== null ? Reflect.get(job, 'kind') : null;
  return (
    typeof Reflect.get(value, 'id') === 'number' &&
    (kind === 'grammar' || kind === 'non-code')
  );
}

type ParseResponse =
  | { id: number; result: FileExtractionResult }
  | { id: number; error: string; code?: string };

function isParseResponse(value: unknown): value is ParseResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'id') === 'number' &&
    (Reflect.has(value, 'result') ||
      typeof Reflect.get(value, 'error') === 'string')
  );
}

/**
 * Serves extraction jobs when this thread was started by
 * {@link WorkerThreadFileExtractor}; returns whether it did. Host entries
 * call it first and skip their own startup when it returns true.
 */
export function serveCodeGraphParseWorkerIfWorkerThread(): boolean {
  if (isMainThread || parentPort === null || !isParseWorkerData(workerData))
    return false;
  const port = parentPort;
  const runtime = CodeGraphParserRuntime.create(workerData.resourcesDir);
  // A worker that cannot load the parser runtime ends itself; the pool then
  // hands its jobs to the in-process extractor instead of failing the build.
  void runtime.catch(() => process.exit(1));
  port.on('message', (request: unknown) => {
    if (!isParseRequest(request)) return;
    void runtime.then(
      (loaded) =>
        extractFileJob(loaded, request.job).then(
          (result) => port.postMessage({ id: request.id, result }),
          (error: unknown) => {
            const code = errnoOf(error);
            port.postMessage({
              id: request.id,
              error: error instanceof Error ? error.message : String(error),
              ...(code === undefined ? {} : { code }),
            });
          },
        ),
      () => undefined,
    );
  });
  return true;
}

/** Rebuilds a worker's error, keeping its errno for failure classification. */
function workerExtractionError(message: string, code: unknown): Error {
  const error = new Error(message);
  const errno = errnoOf({ code });
  return errno === undefined ? error : Object.assign(error, { code: errno });
}

interface PendingJob {
  job: FileExtractionJob;
  resolve: (result: FileExtractionResult) => void;
  reject: (error: Error) => void;
}

interface PoolWorker {
  worker: Worker;
  inFlight: Map<number, PendingJob>;
  alive: boolean;
}

/**
 * Extracts on a fixed set of worker threads, each with its own parser
 * runtime. A worker that fails to start or dies hands its jobs to the
 * in-process fallback, so a host where worker threads cannot load the script
 * still builds the same graph, only serially.
 */
export class WorkerThreadFileExtractor implements CodeGraphFileExtractor {
  public readonly parallelism: number;
  private readonly workers: PoolWorker[] = [];
  private nextJobId = 0;
  private closed = false;

  public constructor(
    options: CodeGraphParseWorkerOptions,
    resourcesDir: string,
    private readonly fallback: CodeGraphFileExtractor,
  ) {
    const count = Math.max(
      1,
      options.count ?? defaultCodeGraphParseWorkerCount(),
    );
    this.parallelism = count;
    const data: ParseWorkerData = {
      [PARSE_WORKER_MARKER]: true,
      resourcesDir,
    };
    for (let index = 0; index < count; index++) {
      let worker: Worker;
      try {
        worker = new Worker(options.scriptPath, {
          workerData: data,
          // Each worker's heap is bounded on its own; one that exceeds it
          // dies and its jobs fall back to the budgeted host thread.
          resourceLimits: {
            maxOldGenerationSizeMb: CODE_GRAPH_PARSE_WORKER_HEAP_MB,
          },
        });
      } catch {
        continue;
      }
      const entry: PoolWorker = { worker, inFlight: new Map(), alive: true };
      worker.on('message', (message: unknown) => {
        if (!isParseResponse(message)) return;
        const pending = entry.inFlight.get(message.id);
        if (pending === undefined) return;
        entry.inFlight.delete(message.id);
        if ('error' in message)
          pending.reject(workerExtractionError(message.error, message.code));
        else pending.resolve(message.result);
      });
      const retire = (): void => {
        if (!entry.alive) return;
        entry.alive = false;
        const orphaned = Array.from(entry.inFlight.values());
        entry.inFlight.clear();
        for (const pending of orphaned) this.dispatch(pending);
      };
      worker.on('error', retire);
      worker.on('exit', retire);
      this.workers.push(entry);
    }
  }

  public extract(job: FileExtractionJob): Promise<FileExtractionResult> {
    return new Promise((resolve, reject) => {
      this.dispatch({ job, resolve, reject });
    });
  }

  private dispatch(pending: PendingJob): void {
    let target: PoolWorker | undefined;
    for (const candidate of this.workers) {
      if (
        candidate.alive &&
        (target === undefined || candidate.inFlight.size < target.inFlight.size)
      )
        target = candidate;
    }
    if (target === undefined || this.closed) {
      this.fallback.extract(pending.job).then(pending.resolve, pending.reject);
      return;
    }
    const id = this.nextJobId++;
    target.inFlight.set(id, pending);
    const request: ParseRequest = { id, job: pending.job };
    target.worker.postMessage(request);
  }

  public async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      this.workers.map(async (entry) => {
        entry.alive = false;
        await entry.worker.terminate();
      }),
    );
  }
}
