import type { MessagePortMain } from 'electron';
import type {
  VoiceChatTarget,
  VoiceModelStatus,
} from '@canopy/protocol/canopy-core';
import type {
  ReadAloudEvent,
  ReadAloudFallbackReason,
  ReadAloudState,
} from '@canopy/desktop-shared/voice-call/read-aloud';
import type {
  CloudTtsConfig,
  LocalTtsFiles,
  TtsModelFiles,
} from '../voice-call/config';
import type { SpeechWorker } from '../voice-call/speech-host';
import type { SpeechWorkerCommand } from '../voice-call/speech-protocol';

const PROGRESS_POLL_MS = 250;
const IDLE_UNLOAD_MS = 60_000;

export interface ReadAloudOwner {
  readonly id: number;
  send(event: ReadAloudEvent, port?: MessagePortMain): void;
  onGone(listener: () => void): () => void;
}

export interface ReadAloudDeps {
  enabled(): boolean;
  modelStatus(): Promise<VoiceModelStatus>;
  installModel(): Promise<VoiceModelStatus>;
  modelDirectory(): Promise<string | null>;
  voiceSettings(): Promise<{
    readonly voice: string;
    readonly speed: number;
    readonly cloud: CloudTtsConfig | null;
  }>;
  startWorker(files: TtsModelFiles): Promise<SpeechWorker>;
  cloudSession(options: {
    readonly config: CloudTtsConfig;
    readonly chat: VoiceChatTarget | null;
    readonly reply: (command: SpeechWorkerCommand) => void;
    readonly onFallback: (reason: ReadAloudFallbackReason) => void;
  }): ReadAloudCloudSession;
  newChannel(): { port1: MessagePortMain; port2: MessagePortMain };
  readonly timers: {
    setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
    clearTimeout(handle: NodeJS.Timeout): void;
  };
}

export interface ReadAloudCloudSession {
  synthesize(event: { id: string; epoch: number; text: string }): void;
  close(): void;
}

interface Session {
  readonly owner: ReadAloudOwner;
  readonly sessionId: string;
  readonly chat: VoiceChatTarget | null;
  readonly offGone: () => void;
  epoch: number | null;
  cloud: ReadAloudCloudSession | null;
  noticed: boolean;
}

interface Engine {
  readonly key: string;
  readonly worker: Promise<SpeechWorker>;
}

function engineKey(files: TtsModelFiles): string {
  const local = (part: LocalTtsFiles | null): unknown[] | null =>
    part === null ? null : [part.root, part.voice, part.speed ?? 1];
  return JSON.stringify(
    files.kind === 'local'
      ? ['local', ...(local(files) ?? [])]
      : [
          'cloud',
          files.modelId,
          files.voiceId,
          files.speed ?? 1,
          local(files.local),
        ],
  );
}

export class ReadAloudService {
  private session: Session | null = null;
  private engine: Engine | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private epoch = 0;

  constructor(private readonly deps: ReadAloudDeps) {}

  async start(
    owner: ReadAloudOwner,
    sessionId: string,
    sentences: readonly string[],
    chat: VoiceChatTarget | null = null,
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
      chat,
      epoch: null,
      cloud: null,
      noticed: false,
      offGone: owner.onGone(() => this.end(session, { state: 'stopped' })),
    };
    this.session = session;

    let settings: Awaited<ReturnType<ReadAloudDeps['voiceSettings']>>;
    try {
      settings = await this.deps.voiceSettings();
    } catch {
      this.end(session, { state: 'failed', reason: 'engine_failed' });
      return;
    }
    if (!this.current(session)) return;

    let files: TtsModelFiles;
    if (settings.cloud !== null) {
      const root = await this.deps.modelDirectory().catch(() => null);
      if (!this.current(session)) return;
      files = {
        ...settings.cloud,
        local:
          root === null
            ? null
            : {
                kind: 'local',
                root,
                voice: settings.voice,
                speed: settings.speed,
              },
      };
    } else {
      const root = await this.ensureModel(session).catch(() => {
        this.end(session, { state: 'failed', reason: 'download_failed' });
        return null;
      });
      if (root === null || !this.current(session)) return;
      files = {
        kind: 'local',
        root,
        voice: settings.voice,
        speed: settings.speed,
      };
    }

    this.emit(session, { state: 'loading' });
    let worker: SpeechWorker;
    try {
      worker = await this.ensureEngine(files);
    } catch {
      this.end(session, { state: 'failed', reason: 'engine_failed' });
      return;
    }
    if (!this.current(session)) return;

    try {
      if (files.kind === 'cloud') {
        const config = files;
        session.cloud = this.deps.cloudSession({
          config,
          chat,
          reply: (command) => worker.post(command),
          onFallback: (reason) =>
            this.fellBack(session, worker, config, settings, reason),
        });
      }
      const { port1, port2 } = this.deps.newChannel();
      worker.transfer({ type: 'output', paced: true }, port1);
      owner.send({ type: 'port', sessionId }, port2);
      this.epoch += 1;
      const epoch = this.epoch;
      session.epoch = epoch;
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

  played(owner: ReadAloudOwner, sessionId: string): void {
    const session = this.session;
    if (session?.owner.id === owner.id && session.sessionId === sessionId)
      this.end(session, { state: 'finished' });
  }

  dispose(): void {
    this.end(this.session, { state: 'stopped' });
    this.unload();
  }

  private current(session: Session): boolean {
    return this.session === session;
  }

  private fellBack(
    session: Session,
    worker: SpeechWorker,
    config: CloudTtsConfig,
    settings: { readonly voice: string; readonly speed: number },
    reason: ReadAloudFallbackReason,
  ): void {
    if (!this.current(session)) return;
    if (!session.noticed) {
      session.noticed = true;
      session.owner.send({
        type: 'notice',
        sessionId: session.sessionId,
        notice: 'cloud_voice_fallback',
        reason,
      });
    }
    if (config.local !== null) return;
    void this.ensureModel(session)
      .catch(() => {
        this.end(session, { state: 'failed', reason: 'download_failed' });
        return null;
      })
      .then((root) => {
        if (root === null || !this.current(session)) return;
        worker.post({
          type: 'local-voices',
          tts: {
            kind: 'local',
            root,
            voice: settings.voice,
            speed: settings.speed,
          },
        });
        this.emit(session, { state: 'playing' });
      });
  }

  private emit(session: Session, state: ReadAloudState): void {
    if (this.current(session))
      session.owner.send({
        type: 'state',
        sessionId: session.sessionId,
        ...state,
      });
  }

  private end(session: Session | null, last: ReadAloudState): void {
    if (session === null || !this.current(session)) return;
    this.emit(session, last);
    this.session = null;
    session.offGone();
    session.cloud?.close();
    session.cloud = null;
    if (session.epoch !== null && this.engine) {
      this.epoch += 1;
      const epoch = this.epoch;
      void this.engine.worker.then(
        (worker) => worker.post({ type: 'cancel', epoch }),
        () => undefined,
      );
    }
    this.scheduleIdle();
  }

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
          this.end(session, { state: 'stopped' });
          return null;
      }
      await new Promise<void>((done) =>
        this.deps.timers.setTimeout(done, PROGRESS_POLL_MS),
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
          if (event.type === 'synthesize') {
            const session = this.session;
            if (
              this.engine === engine &&
              session?.epoch === event.epoch &&
              session.cloud !== null
            )
              session.cloud.synthesize(event);
            return;
          }
          if (event.type !== 'error') return;
          if (event.code === 'synthesis_failed') return;
          const session = this.session;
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
    }, IDLE_UNLOAD_MS);
  }

  private cancelIdle(): void {
    if (this.idleTimer !== null) this.deps.timers.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
