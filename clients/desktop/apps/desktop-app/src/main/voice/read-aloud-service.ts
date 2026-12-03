import type { MessagePortMain } from 'electron';
import type { VoiceModelStatus } from '@canopy/protocol/canopy-core';
import type {
  ReadAloudEvent,
  ReadAloudState,
} from '@canopy/desktop-shared/voice-call/read-aloud';
import type { TtsModelFiles } from '../voice-call/config';
import type { SpeechWorker } from '../voice-call/speech-host';

/** How often a first-use download's progress is read. */
const PROGRESS_POLL_MS = 250;
/** How long the engine stays loaded after the last session ends. */
const IDLE_UNLOAD_MS = 60_000;

/** The window a session plays in. */
export interface ReadAloudOwner {
  /** Identifies the window, so only it can stop or finish its session. */
  readonly id: number;
  send(event: ReadAloudEvent, port?: MessagePortMain): void;
  /** Calls `listener` once the window goes away; returns its removal. */
  onGone(listener: () => void): () => void;
}

export interface ReadAloudDeps {
  /** Whether voice features are on now. */
  enabled(): boolean;
  /** `core.voice.model.status.get`. */
  modelStatus(): Promise<VoiceModelStatus>;
  /** `core.voice.model.install`; rejects with a message to show. */
  installModel(): Promise<VoiceModelStatus>;
  /** The verified voices' directory, or null when none is installed. */
  modelDirectory(): Promise<string | null>;
  /** The chosen voice and speaking speed. */
  voiceSettings(): Promise<{ readonly voice: string; readonly speed: number }>;
  startWorker(files: TtsModelFiles): Promise<SpeechWorker>;
  newChannel(): { port1: MessagePortMain; port2: MessagePortMain };
  readonly timers: {
    setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
    clearTimeout(handle: NodeJS.Timeout): void;
  };
  readonly pollMs?: number;
  readonly idleMs?: number;
}

interface Session {
  readonly owner: ReadAloudOwner;
  readonly sessionId: string;
  readonly offGone: () => void;
  /** Set once its sentences went to the engine. */
  epoch: number | null;
}

interface Engine {
  readonly key: string;
  readonly worker: Promise<SpeechWorker>;
}

function engineKey(files: TtsModelFiles): string {
  return JSON.stringify([files.root, files.voice, files.speed ?? 1]);
}

/**
 * Read aloud in main (CAN-8467). One session plays at a time across every
 * window. A first read aloud downloads the voices through `core.voice.*`,
 * reporting progress to the window, and continues by itself once they
 * verified. The speech engine loads on first use, in its own utility
 * process, and unloads after a minute with nothing to say. Its audio goes
 * straight to the window over a port; main sees only text.
 */
export class ReadAloudService {
  private session: Session | null = null;
  private engine: Engine | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private epoch = 0;

  constructor(private readonly deps: ReadAloudDeps) {}

  /** The session playing now, for tests and diagnostics. */
  get activeSessionId(): string | null {
    return this.session?.sessionId ?? null;
  }

  /** Whether the engine is loaded (or loading) now. */
  get engineLoaded(): boolean {
    return this.engine !== null;
  }

  async start(
    owner: ReadAloudOwner,
    sessionId: string,
    sentences: readonly string[],
  ): Promise<void> {
    if (!this.deps.enabled()) {
      owner.send({
        type: 'state',
        sessionId,
        state: 'failed',
        reason: 'disabled',
      });
      return;
    }
    this.end(this.session, { state: 'stopped' });
    this.cancelIdle();
    const session: Session = {
      owner,
      sessionId,
      epoch: null,
      offGone: owner.onGone(() => this.end(session, { state: 'stopped' })),
    };
    this.session = session;

    const root = await this.ensureModel(session).catch(() => {
      this.end(session, { state: 'failed', reason: 'download_failed' });
      return null;
    });
    if (root === null || !this.current(session)) return;

    this.emit(session, { state: 'loading' });
    let worker: SpeechWorker;
    try {
      const settings = await this.deps.voiceSettings();
      worker = await this.ensureEngine({ root, ...settings });
    } catch {
      this.end(session, { state: 'failed', reason: 'engine_failed' });
      return;
    }
    if (!this.current(session)) return;

    try {
      const { port1, port2 } = this.deps.newChannel();
      worker.transfer({ type: 'output', paced: true }, port1);
      owner.send({ type: 'port', sessionId }, port2);
      this.epoch += 1;
      const epoch = this.epoch;
      session.epoch = epoch;
      // Drops anything an earlier session left queued.
      worker.post({ type: 'cancel', epoch });
      sentences.forEach((text, index) =>
        worker.post({
          type: 'speak',
          id: `${sessionId}-${index}`,
          text,
          epoch,
        }),
      );
      this.emit(session, { state: 'playing' });
    } catch {
      this.end(session, { state: 'failed', reason: 'engine_failed' });
    }
  }

  stop(owner: ReadAloudOwner, sessionId: string): void {
    const session = this.session;
    if (session?.owner.id === owner.id && session.sessionId === sessionId)
      this.end(session, { state: 'stopped' });
  }

  /** The window played the session's last sentence. */
  played(owner: ReadAloudOwner, sessionId: string): void {
    const session = this.session;
    if (session?.owner.id === owner.id && session.sessionId === sessionId)
      this.end(session, { state: 'finished' });
  }

  /**
   * Stops playback and unloads the engine: at quit, and when voice features
   * turn off (the window's speaker button is gone then, so nothing else
   * could stop it).
   */
  dispose(): void {
    this.end(this.session, { state: 'stopped' });
    this.unload();
  }

  private current(session: Session): boolean {
    return this.session === session;
  }

  private emit(session: Session, state: ReadAloudState): void {
    if (this.current(session))
      session.owner.send({
        type: 'state',
        sessionId: session.sessionId,
        ...state,
      });
  }

  /** Ends `session` with its last state, if it is still the current one. */
  private end(session: Session | null, last: ReadAloudState): void {
    if (session === null || !this.current(session)) return;
    this.emit(session, last);
    this.session = null;
    session.offGone();
    if (session.epoch !== null && this.engine) {
      // Drops whatever it was still synthesizing for the session.
      this.epoch += 1;
      const epoch = this.epoch;
      void this.engine.worker.then(
        (worker) => worker.post({ type: 'cancel', epoch }),
        () => undefined,
      );
    }
    this.scheduleIdle();
  }

  /**
   * The verified voices' directory, downloading them first when they are
   * missing. Null when the session ended or failed meanwhile.
   */
  private async ensureModel(session: Session): Promise<string | null> {
    const installed = await this.deps.modelDirectory();
    if (installed !== null) return installed;
    this.emit(session, { state: 'preparing', progress: null });
    let status: VoiceModelStatus;
    try {
      status = await this.deps.installModel();
    } catch (error) {
      this.end(session, {
        state: 'failed',
        reason: 'download_failed',
        message: error instanceof Error ? error.message : undefined,
      });
      return null;
    }
    // The download runs in core whether or not this session lasts; a stop
    // only stops waiting for it.
    for (;;) {
      if (!this.current(session)) return null;
      switch (status.state) {
        case 'installed':
          return this.verified(session);
        case 'downloading':
        case 'verifying':
          this.emit(session, {
            state: 'preparing',
            progress: status.progress,
          });
          break;
        case 'failed':
          this.end(session, {
            state: 'failed',
            reason: 'download_failed',
            ...(status.failure ? { message: status.failure.message } : {}),
          });
          return null;
        case 'unsupported':
          this.end(session, { state: 'failed', reason: 'disabled' });
          return null;
        case 'notInstalled':
          // Someone cancelled or removed the download.
          this.end(session, { state: 'stopped' });
          return null;
      }
      await new Promise<void>((done) =>
        this.deps.timers.setTimeout(done, this.deps.pollMs ?? PROGRESS_POLL_MS),
      );
      status = await this.deps.modelStatus();
    }
  }

  private async verified(session: Session): Promise<string | null> {
    const root = await this.deps.modelDirectory();
    if (root === null)
      this.end(session, { state: 'failed', reason: 'download_failed' });
    return root;
  }

  private ensureEngine(files: TtsModelFiles): Promise<SpeechWorker> {
    const key = engineKey(files);
    if (this.engine?.key === key) return this.engine.worker;
    this.unload();
    const worker = this.deps.startWorker(files);
    const engine: Engine = { key, worker };
    this.engine = engine;
    worker.then(
      (started) => {
        started.onEvent((event) => {
          if (event.type !== 'error') return;
          // The worker still sends the window an empty `end` for a sentence
          // it couldn't synthesize, so the reply skips it and keeps going.
          // Only the engine exiting or failing to load ends a reply.
          if (event.code === 'synthesis_failed') return;
          const session = this.session;
          // A sentence of an earlier session failing doesn't end this one.
          if (event.epoch !== undefined && event.epoch !== session?.epoch)
            return;
          if (session?.epoch != null && this.engine === engine)
            this.end(session, { state: 'failed', reason: 'engine_failed' });
        });
        started.onExit(() => {
          if (this.engine !== engine) return;
          this.engine = null;
          const session = this.session;
          if (session?.epoch != null)
            this.end(session, { state: 'failed', reason: 'engine_failed' });
        });
      },
      () => {
        if (this.engine === engine) this.engine = null;
      },
    );
    return worker;
  }

  private unload(): void {
    this.cancelIdle();
    const engine = this.engine;
    this.engine = null;
    void engine?.worker.then(
      (worker) => worker.kill(),
      () => undefined,
    );
  }

  private scheduleIdle(): void {
    this.cancelIdle();
    if (this.engine === null) return;
    this.idleTimer = this.deps.timers.setTimeout(() => {
      this.idleTimer = null;
      if (this.session === null) this.unload();
    }, this.deps.idleMs ?? IDLE_UNLOAD_MS);
  }

  private cancelIdle(): void {
    if (this.idleTimer !== null) this.deps.timers.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
