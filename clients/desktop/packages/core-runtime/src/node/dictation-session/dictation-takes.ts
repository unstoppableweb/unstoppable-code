import {
  MAX_DICTATION_FRAME,
  type DictationWorkerCommand,
  type DictationWorkerEvent,
} from './dictation-protocol';
import type { AsrModelFiles } from './files';

export type DictationFailure = 'engine_failed' | 'engine_stopped';

export type DictationTakeEvent =
  | {
      readonly type: 'interim';
      readonly sessionId: string;
      readonly text: string;
    }
  | {
      readonly type: 'final';
      readonly sessionId: string;
      readonly text: string;
    }
  | { readonly type: 'stopped'; readonly sessionId: string }
  | {
      readonly type: 'error';
      readonly sessionId: string;
      readonly reason: DictationFailure;
    };

export class DictationStartError extends Error {
  constructor(readonly reason: 'active' | 'model_missing' | 'engine_failed') {
    super(`Dictation did not start: ${reason}`);
    this.name = 'DictationStartError';
  }
}

export interface DictationWorker {
  post(command: DictationWorkerCommand): void;
  onEvent(listener: (event: DictationWorkerEvent) => void): void;
  onExit(listener: () => void): void;
  kill(): void;
}

export interface ForkedDictationWorker {
  readonly worker: DictationWorker;
  readonly ready: Promise<void>;
}

const IDLE_MS = 2 * 60_000;
const FINISH_TIMEOUT_MS = 45_000;

const FINISHING_WAIT_MS = 5_000;

const ENGINE_STOPPED: DictationFailure = 'engine_stopped';
const ENGINE_FAILED: DictationFailure = 'engine_failed';

export type DictationEventListener = (event: DictationTakeEvent) => void;

export interface DictationTakesDeps {
  resolveModel(): Promise<AsrModelFiles | null>;
  fork(asr: AsrModelFiles): ForkedDictationWorker;
  emit: DictationEventListener;
}

interface Engine {
  readonly worker: DictationWorker;
  readonly model: AsrModelFiles;
  loaded: boolean;
}

interface Take {
  readonly sessionId: string;
  readonly take: number;
  readonly engine: Engine;
  stopping: boolean;
  finishTimer: ReturnType<typeof setTimeout> | null;
  waitedOn: boolean;
  readonly finished: Promise<void>;
  readonly markFinished: () => void;
}

export function pcm16ToFloat32(pcm: Buffer): Float32Array {
  const samples = new Float32Array(Math.floor(pcm.length / 2));
  for (let index = 0; index < samples.length; index += 1)
    samples[index] = pcm.readInt16LE(index * 2) / 0x8000;
  return samples;
}

function sameModel(a: AsrModelFiles, b: AsrModelFiles): boolean {
  return a.root === b.root && a.model === b.model;
}

export class DictationTakes {
  private engine: Engine | null = null;
  private active: Take | null = null;
  private nextTake = 1;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingStartIds = new Set<string>();
  private abortedStartIds = new Set<string>();
  private stoppedStartIds = new Set<string>();
  constructor(private readonly deps: DictationTakesDeps) {}

  async start(sessionId: string): Promise<void> {
    const finishing = this.active?.stopping ? this.active.finished : null;
    if ((this.active && !finishing) || this.pendingStartIds.size > 0)
      throw new DictationStartError('active');
    this.pendingStartIds.add(sessionId);
    let model: AsrModelFiles | null;
    let stopped = false;
    let aborted = false;
    try {
      if (finishing) {
        const stopping = this.active;
        if (stopping?.stopping) {
          stopping.waitedOn = true;
          this.armFinishTimeout(stopping, FINISHING_WAIT_MS);
        }
        await finishing;
      }
      model = await this.deps.resolveModel();
    } finally {
      this.pendingStartIds.delete(sessionId);
      stopped = this.stoppedStartIds.delete(sessionId);
      aborted = this.abortedStartIds.delete(sessionId);
    }
    if (aborted) return;
    if (model === null) throw new DictationStartError('model_missing');
    let engine: Engine;
    try {
      engine = this.ensureEngine(model);
    } catch {
      throw new DictationStartError('engine_failed');
    }
    this.cancelIdle();
    let markFinished = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      markFinished = resolve;
    });
    const take: Take = {
      sessionId,
      take: this.nextTake++,
      engine,
      stopping: false,
      waitedOn: false,
      finishTimer: null,
      finished,
      markFinished,
    };
    this.active = take;
    engine.worker.post({ type: 'take', take: take.take });
    if (stopped) this.stop(sessionId);
  }

  pushAudio(sessionId: string, pcm: Buffer): void {
    const take = this.active;
    if (!take || take.sessionId !== sessionId || take.stopping) return;
    const samples = pcm16ToFloat32(pcm);
    for (let at = 0; at < samples.length; at += MAX_DICTATION_FRAME)
      take.engine.worker.post({
        type: 'audio',
        take: take.take,
        samples: samples.subarray(at, at + MAX_DICTATION_FRAME).slice(),
      });
  }

  stop(sessionId: string): void {
    if (this.pendingStartIds.has(sessionId)) {
      this.stoppedStartIds.add(sessionId);
      return;
    }
    const take = this.active;
    if (!take || take.sessionId !== sessionId || take.stopping) return;
    take.stopping = true;
    take.engine.worker.post({ type: 'finish', take: take.take });
    this.armFinishClock(take);
  }

  private armFinishClock(take: Take): void {
    if (take.waitedOn || !take.engine.loaded) return;
    this.armFinishTimeout(take, FINISH_TIMEOUT_MS);
  }

  private armFinishTimeout(take: Take, ms: number): void {
    if (take.finishTimer !== null) clearTimeout(take.finishTimer);
    take.finishTimer = setTimeout(() => {
      if (this.active !== take) return;
      this.fail(take, ENGINE_STOPPED);
      if (take.engine.loaded) this.dropEngine(take.engine);
      else take.engine.worker.post({ type: 'discard', take: take.take });
    }, ms);
  }

  cancel(sessionId: string): void {
    if (this.pendingStartIds.delete(sessionId)) {
      this.stoppedStartIds.delete(sessionId);
      this.abortedStartIds.add(sessionId);
      const finishing = this.active;
      if (finishing?.waitedOn) {
        finishing.waitedOn = false;
        if (finishing.finishTimer !== null) clearTimeout(finishing.finishTimer);
        finishing.finishTimer = null;
        this.armFinishClock(finishing);
      }
      return;
    }
    const take = this.active;
    if (!take || take.sessionId !== sessionId) return;
    take.engine.worker.post({ type: 'discard', take: take.take });
    this.end(take);
  }

  shutdown(): void {
    this.pendingStartIds.forEach((pending) =>
      this.abortedStartIds.add(pending),
    );
    if (this.active) this.end(this.active);
    this.cancelIdle();
    if (this.engine) this.dropEngine(this.engine);
  }

  private ensureEngine(model: AsrModelFiles): Engine {
    const current = this.engine;
    if (current && sameModel(current.model, model)) return current;
    if (current) this.dropEngine(current);
    const { worker, ready } = this.deps.fork(model);
    const engine: Engine = { worker, model, loaded: false };
    this.engine = engine;
    worker.onEvent((event) => this.onEvent(engine, event));
    worker.onExit(() => {
      if (this.active?.engine === engine)
        this.fail(this.active, ENGINE_STOPPED);
      if (this.engine === engine) this.engine = null;
    });
    ready.then(
      () => {
        engine.loaded = true;
        const take = this.active;
        if (take?.engine === engine && take.stopping) this.armFinishClock(take);
      },
      () => {
        if (this.active?.engine === engine)
          this.fail(this.active, ENGINE_FAILED);
        this.dropEngine(engine);
      },
    );
    return engine;
  }

  private onEvent(engine: Engine, event: DictationWorkerEvent): void {
    const take = this.active;
    if (!take || take.engine !== engine) return;
    if (event.type === 'transcript' && event.take === take.take) {
      if (!event.final) {
        if (!take.stopping)
          this.deps.emit({
            type: 'interim',
            sessionId: take.sessionId,
            text: event.text,
          });
        return;
      }
      this.end(take);
      this.deps.emit({
        type: 'final',
        sessionId: take.sessionId,
        text: event.text,
      });
      this.deps.emit({ type: 'stopped', sessionId: take.sessionId });
    } else if (
      event.type === 'error' &&
      (event.take === undefined || event.take === take.take)
    ) {
      this.fail(
        take,
        event.code === 'model_load_failed' || event.code === 'bad_init'
          ? ENGINE_FAILED
          : ENGINE_STOPPED,
      );
    }
  }

  private fail(take: Take, reason: DictationFailure): void {
    this.end(take);
    this.deps.emit({ type: 'error', sessionId: take.sessionId, reason });
  }

  private end(take: Take): void {
    if (this.active !== take) return;
    if (take.finishTimer !== null) clearTimeout(take.finishTimer);
    this.active = null;
    take.markFinished();
    this.scheduleIdle();
  }

  private scheduleIdle(): void {
    this.cancelIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.active && this.engine) this.dropEngine(this.engine);
    }, IDLE_MS);
  }

  private cancelIdle(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private dropEngine(engine: Engine): void {
    if (this.engine === engine) this.engine = null;
    engine.worker.kill();
  }
}
