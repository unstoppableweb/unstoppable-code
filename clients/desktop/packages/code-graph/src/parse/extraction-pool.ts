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

export interface CodeGraphFileExtractor {
  extract(job: FileExtractionJob): Promise<FileExtractionResult>;
  readonly parallelism: number;
  close(): Promise<void>;
}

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

export interface CodeGraphParseWorkerOptions {
  scriptPath: string;
  count?: number;
}

const PARSE_WORKER_MARKER = 'canopyCodeGraphParseWorker';

const CODE_GRAPH_PARSE_WORKER_HEAP_MB = 1024;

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

export function serveCodeGraphParseWorkerIfWorkerThread(): boolean {
  if (isMainThread || parentPort === null || !isParseWorkerData(workerData))
    return false;
  const port = parentPort;
  const runtime = CodeGraphParserRuntime.create(workerData.resourcesDir);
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
