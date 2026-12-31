import type { VoiceEventPayload } from '@canopy/desktop-shared/types';
import { logMainProcessError } from '../lib/main-process-logging';
import type { AsrModelFiles } from '../voice-call/config';
import type {
  ForkedSpeechWorker,
  SpeechWorker,
} from '../voice-call/speech-host';
import {
  MAX_DICTATION_FRAME,
  type SpeechWorkerEvent,
} from '../voice-call/speech-protocol';

/*
 * The composer's dictation on macOS and Linux: voice mode's Moonshine engine and
 * recognition model in a speech worker, in place of a helper process. The
 * session contract is the Linux helper's: `interim` as words arrive, then
 * `final` and `stopped` once the audio ends, or `error`. A cancelled take
 * reports nothing.
 *
 * The worker stays loaded for a while after a take, so the next one starts
 * without loading the model again.
 */

/** How long an idle worker keeps the model loaded. */
const IDLE_MS = 2 * 60_000;
/** How long a stopped take may wait for its transcript (a cold model included). */
const FINISH_TIMEOUT_MS = 45_000;

/** How long a new take waits for a stopped one's transcript. */
const FINISHING_WAIT_MS = 5_000;

const ENGINE_STOPPED = 'The speech engine stopped. Try again.';
const ENGINE_FAILED = "The speech engine couldn't start. Try again.";

export type DictationEventListener = (event: VoiceEventPayload) => void;

export interface MoonshineDictationDeps {
  /** The verified recognition model, or null when none is installed. */
  resolveModel(): Promise<AsrModelFiles | null>;
  fork(asr: AsrModelFiles): ForkedSpeechWorker;
  emit: DictationEventListener;
  readonly idleMs?: number;
  readonly finishTimeoutMs?: number;
}

interface Engine {
  readonly worker: SpeechWorker;
  readonly model: AsrModelFiles;
  /** The model loaded; until then, the load's own timeout governs. */
  loaded: boolean;
}

interface Take {
  readonly sessionId: string;
  readonly take: number;
  readonly engine: Engine;
  stopping: boolean;
  finishTimer: ReturnType<typeof setTimeout> | null;
  /** A new take waits on this one's words, so they get less time. */
  waitedOn: boolean;
  /** Settles when the take is over, however it ended. */
  readonly finished: Promise<void>;
  readonly markFinished: () => void;
}

/** 16-bit little-endian PCM (the composer's microphone) as float samples. */
export function pcm16ToFloat32(pcm: Buffer): Float32Array {
  const samples = new Float32Array(Math.floor(pcm.length / 2));
  for (let index = 0; index < samples.length; index += 1)
    samples[index] = pcm.readInt16LE(index * 2) / 0x8000;
  return samples;
}

function sameModel(a: AsrModelFiles, b: AsrModelFiles): boolean {
  return a.root === b.root && a.model === b.model;
}

export class MoonshineDictation {
  private engine: Engine | null = null;
  private active: Take | null = null;
  private nextTake = 1;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingStartIds = new Set<string>();
  private abortedStartIds = new Set<string>();
  /** Takes stopped while they were still starting; they finish once started. */
  private stoppedStartIds = new Set<string>();
  constructor(private readonly deps: MoonshineDictationDeps) {}

  async start(sessionId: string): Promise<void> {
    // A take that was stopped is only finishing: the new one waits for its
    // words instead of refusing to start or cutting them off.
    const finishing = this.active?.stopping ? this.active.finished : null;
    if ((this.active && !finishing) || this.pendingStartIds.size > 0)
      throw new Error('Voice session already active');
    this.pendingStartIds.add(sessionId);
    let model: AsrModelFiles | null;
    let stopped = false;
    let aborted = false;
    try {
      if (finishing) {
        // Waiting for its words: if they are late, give up on that take
        // rather than leave this start hanging, and start on a fresh engine.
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
    if (model === null)
      throw new Error(
        'Voice input unavailable: Download the speech model to use dictation.',
      );
    let engine: Engine;
    try {
      engine = this.ensureEngine(model);
    } catch (error) {
      logMainProcessError('Dictation speech worker failed to start', error);
      throw new Error(ENGINE_FAILED);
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
    // Stopped before it started: it ends with whatever little it heard.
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

  /**
   * Gives a stopped take a deadline for its words. A slow first load only
   * delays them, under the load's own timeout, so the deadline starts once
   * the engine has loaded. A take another start waits on gets a short one
   * at once: the new take must not wait out a cold load.
   */
  private armFinishClock(take: Take): void {
    // A waited-on take's short deadline is already running.
    if (take.waitedOn || !take.engine.loaded) return;
    this.armFinishTimeout(take, this.deps.finishTimeoutMs ?? FINISH_TIMEOUT_MS);
  }

  /** Fails a stopped take if its words take longer than `ms`. */
  private armFinishTimeout(take: Take, ms: number): void {
    if (take.finishTimer !== null) clearTimeout(take.finishTimer);
    take.finishTimer = setTimeout(() => {
      if (this.active !== take) return;
      this.fail(take, ENGINE_STOPPED);
      // A loaded engine that missed the deadline is stuck: start afresh. One
      // still loading keeps loading for the next take, without this one.
      if (take.engine.loaded) this.dropEngine(take.engine);
      else take.engine.worker.post({ type: 'discard', take: take.take });
    }, ms);
  }

  cancel(sessionId: string): void {
    // Cancelling a take that is still starting frees the slot at once, so a
    // new start may begin before the old model lookup settles; the old start
    // then finds itself aborted and returns without touching the new take.
    if (this.pendingStartIds.delete(sessionId)) {
      this.stoppedStartIds.delete(sessionId);
      this.abortedStartIds.add(sessionId);
      // Nothing waits on the stopped take now: it gets its full time back.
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

  /** Ends any take and unloads the engine (the app is quitting). */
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
    // A new model version installed since the last take.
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

  private onEvent(engine: Engine, event: SpeechWorkerEvent): void {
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
      event.code !== 'synthesis_failed' &&
      (event.take === undefined || event.take === take.take)
    ) {
      // Any engine failure that isn't another take's ends this one.
      this.fail(
        take,
        event.code === 'model_load_failed' || event.code === 'bad_init'
          ? ENGINE_FAILED
          : ENGINE_STOPPED,
      );
    }
  }

  private fail(take: Take, message: string): void {
    this.end(take);
    this.deps.emit({ type: 'error', sessionId: take.sessionId, message });
  }

  /** The take is over; the engine idles. */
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
    }, this.deps.idleMs ?? IDLE_MS);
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
