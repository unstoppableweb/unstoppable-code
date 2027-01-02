import { Worker } from 'node:worker_threads';

const MASKING_DEADLINE_MS = 60_000;

function maskingError(detail: string, name = 'Error'): Error {
  const error = new Error(`Transcript masking ${detail}`);
  error.name = name;
  return error;
}

function nameOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : undefined;
}

export class TranscriptMaskingRunner {
  private worker: Worker | undefined;
  private terminated: Promise<unknown> = Promise.resolve();
  private last: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private answer: ((reply: unknown) => void) | undefined;
  private fail: ((error: Error) => void) | undefined;

  constructor(
    private readonly workerScript: string,
    private readonly deadlineMs = MASKING_DEADLINE_MS,
    private readonly source: 'path' | 'code' = 'path',
  ) {}

  run<Reply>(
    load: () => Promise<object | undefined>,
    parseReply: (reply: unknown) => Reply | undefined,
  ): Promise<Reply | undefined> {
    const job = this.last.then(() => this.runNext(load, parseReply));
    this.last = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  stop(): void {
    this.stopped = true;
    if (this.fail) this.fail(maskingError('has stopped', 'AbortError'));
    else this.discardWorker();
  }

  private async runNext<Reply>(
    load: () => Promise<object | undefined>,
    parseReply: (reply: unknown) => Reply | undefined,
  ): Promise<Reply | undefined> {
    if (this.stopped) throw maskingError('has stopped', 'AbortError');
    const job = { over: false };
    let deadline: NodeJS.Timeout | undefined;
    const failed = new Promise<never>((_resolve, reject) => {
      const fail = (error: Error): void => {
        this.discardWorker();
        reject(error);
      };
      this.fail = fail;
      deadline = setTimeout(
        () => fail(maskingError('timed out', 'TimeoutError')),
        this.deadlineMs,
      );
    });
    try {
      return await Promise.race([failed, this.mask(job, load, parseReply)]);
    } finally {
      job.over = true;
      clearTimeout(deadline);
      this.fail = undefined;
      this.answer = undefined;
    }
  }

  private async mask<Reply>(
    job: { readonly over: boolean },
    load: () => Promise<object | undefined>,
    parseReply: (reply: unknown) => Reply | undefined,
  ): Promise<Reply | undefined> {
    await this.terminated;
    const request = await load();
    if (request === undefined || job.over) return undefined;
    const reply = parseReply(await this.ask(request));
    if (reply === undefined) {
      this.discardWorker();
      throw maskingError('gave an invalid answer');
    }
    return reply;
  }

  private ask(request: object): Promise<unknown> {
    return new Promise((resolve) => {
      this.answer = resolve;
      this.worker ??= this.startWorker();
      this.worker.postMessage(request);
    });
  }

  private startWorker(): Worker {
    const worker = new Worker(this.workerScript, {
      eval: this.source === 'code',
      name: 'transcript-masking',
      resourceLimits: { maxOldGenerationSizeMb: 512, stackSizeMb: 1 },
    });
    const end = (error: Error): void => {
      if (this.worker !== worker) return;
      if (this.fail) this.fail(error);
      else this.discardWorker();
    };
    worker.on('message', (reply: unknown) => {
      if (this.worker === worker) this.answer?.(reply);
    });
    const failed = (error: unknown): void =>
      end(maskingError('failed', nameOf(error)));
    worker.on('messageerror', failed);
    worker.on('error', failed);
    worker.on('exit', () => end(maskingError('ended early')));
    worker.unref();
    return worker;
  }

  private discardWorker(): void {
    const { worker } = this;
    if (!worker) return;
    this.worker = undefined;
    this.terminated = worker.terminate();
  }
}
