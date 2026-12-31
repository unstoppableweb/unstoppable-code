import type {
  VoiceCallEvent,
  VoiceSpeechModelFailure,
  VoiceSpeechModels,
} from '@canopy/protocol/remote-control';

/** A speech model's status, as `core.dictation.model.*` and `core.voice.model.*` report it. */
export interface SpeechModelStatusView {
  readonly state:
    | 'unsupported'
    | 'notInstalled'
    | 'downloading'
    | 'verifying'
    | 'installed'
    | 'failed';
  readonly model: { readonly sizeBytes: number } | null;
  readonly progress: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
  } | null;
  readonly failure: { readonly code: string } | null;
  readonly sourceConfigured: boolean;
}

/** One model's status and install, on the desktop dispatcher. */
export interface SpeechModelActions {
  status(): Promise<SpeechModelStatusView>;
  install(): Promise<SpeechModelStatusView>;
}

/** A phone session that hears the download's progress. */
export interface SpeechModelWatcher {
  /** Identifies the session, so asking twice adds it once. */
  readonly key: string;
  push(event: VoiceCallEvent): void;
  /** Calls `listener` once the session is gone; returns its removal. */
  onGone(listener: () => void): () => void;
}

export interface SpeechModelPreparerDeps {
  /** The recognition model (`core.dictation.model.*`). */
  readonly recognition: SpeechModelActions;
  /** The voices (`core.voice.model.*`). */
  readonly voices: SpeechModelActions;
  readonly timers: {
    setTimeout(callback: () => void, ms: number): unknown;
  };
  readonly pollMs?: number;
  /**
   * How long a download may report no progress before it counts as failed
   * (`network`), so a stalled install doesn't hold every later ask.
   */
  readonly stallMs?: number;
  log?(message: string, fields?: Record<string, unknown>): void;
}

const DEFAULT_POLL_MS = 500;
const DEFAULT_STALL_MS = 5 * 60_000;

const FAILURE_CODES: Readonly<Record<string, VoiceSpeechModelFailure>> = {
  sourceUnavailable: 'source_unavailable',
  network: 'network',
  checksum: 'checksum',
  storage: 'storage',
};

/** Why a model is not getting installed, or null while it is (or is done). */
function failureOf(
  status: SpeechModelStatusView,
): { failure?: VoiceSpeechModelFailure } | null {
  switch (status.state) {
    case 'installed':
    case 'downloading':
    case 'verifying':
      return null;
    case 'failed': {
      const failure =
        status.failure === null
          ? undefined
          : FAILURE_CODES[status.failure.code];
      return failure === undefined ? {} : { failure };
    }
    case 'notInstalled':
      // After an install: no download location, or someone stopped it.
      return {
        failure: status.sourceConfigured ? 'cancelled' : 'source_unavailable',
      };
    case 'unsupported':
      // Voice features turned off; the next capabilities answer `disabled`.
      return {};
  }
}

function sizeOf(status: SpeechModelStatusView): number {
  return status.model?.sizeBytes ?? status.progress?.totalBytes ?? 0;
}

function sameProgress(a: VoiceSpeechModels, b: VoiceSpeechModels): boolean {
  return (
    a.state === b.state &&
    a.receivedBytes === b.receivedBytes &&
    a.totalBytes === b.totalBytes &&
    a.failure === b.failure
  );
}

/**
 * Gets the speech models for a phone's call (CAN-8781): the recognition
 * model, then the voices, installed and verified by core as desktop voice
 * mode installs them. One download at a time on this computer; every phone
 * session that asks while it runs hears its progress as `speech-models`
 * events, ending with `installed` or `failed`. A later ask after it ends
 * starts again, so a failed download is retried when the phone asks again.
 */
export class SpeechModelPreparer {
  private readonly watchers = new Map<
    string,
    { watcher: SpeechModelWatcher; off: () => void }
  >();
  private run: Promise<VoiceSpeechModels> | null = null;
  private latest: VoiceSpeechModels | null = null;
  /** Settles once the current download reports its first progress. */
  private firstProgress: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SpeechModelPreparerDeps) {}

  /**
   * Starts getting the models unless a download already runs, adds
   * `watcher` to the sessions that hear it, and answers its progress once
   * the download has started (or failed to).
   */
  async prepare(watcher: SpeechModelWatcher): Promise<VoiceSpeechModels> {
    this.addWatcher(watcher);
    // Never rejects: a failure ends the download as `failed`.
    this.run ??= this.start();
    await this.firstProgress;
    return this.latest ?? (await this.run);
  }

  private addWatcher(watcher: SpeechModelWatcher): void {
    if (this.watchers.has(watcher.key)) return;
    const off = watcher.onGone(() => {
      this.watchers.delete(watcher.key);
    });
    this.watchers.set(watcher.key, { watcher, off });
  }

  private start(): Promise<VoiceSpeechModels> {
    this.latest = null;
    let started: () => void = () => undefined;
    this.firstProgress = new Promise((resolve) => {
      started = resolve;
    });
    const done = this.download(started).then(
      (result) => result,
      (error: unknown): VoiceSpeechModels => {
        this.deps.log?.('[voice-call] Speech model download failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return { state: 'failed', receivedBytes: 0, totalBytes: 0 };
      },
    );
    return done.then((result) => {
      this.publish(result);
      started();
      this.finish();
      return result;
    });
  }

  private async download(started: () => void): Promise<VoiceSpeechModels> {
    // A paired phone's ask downloads here, as main's own caller: a deliberate
    // exception to core refusing remote callers' installs (CAN-8781). Settings
    // → Voice shows the download as it runs; this log records who started it.
    this.deps.log?.('[voice-call] Getting the speech models for a phone call', {
      sessions: this.watchers.size,
    });
    const pollMs = this.deps.pollMs ?? DEFAULT_POLL_MS;
    const stallPolls = Math.ceil(
      (this.deps.stallMs ?? DEFAULT_STALL_MS) / pollMs,
    );
    const models = [this.deps.recognition, this.deps.voices];
    const statuses = await Promise.all(models.map((model) => model.status()));
    const totalBytes = statuses.reduce(
      (sum, status) => sum + sizeOf(status),
      0,
    );
    let doneBytes = 0;
    for (const [index, model] of models.entries()) {
      let status = statuses[index] ?? (await model.status());
      if (status.state !== 'installed') {
        if (status.state !== 'downloading' && status.state !== 'verifying')
          status = await model.install();
        let stalled = 0;
        let last = '';
        for (;;) {
          const failed = failureOf(status);
          if (failed !== null)
            return {
              state: 'failed',
              receivedBytes: doneBytes,
              totalBytes,
              ...failed,
            };
          if (status.state === 'installed') break;
          const seen = `${status.state}:${String(status.progress?.receivedBytes ?? 0)}`;
          stalled = seen === last ? stalled + 1 : 0;
          last = seen;
          if (stalled >= stallPolls)
            return {
              state: 'failed',
              receivedBytes: doneBytes + (status.progress?.receivedBytes ?? 0),
              totalBytes,
              failure: 'network',
            };
          this.publish({
            state: status.state === 'verifying' ? 'verifying' : 'downloading',
            receivedBytes: doneBytes + (status.progress?.receivedBytes ?? 0),
            totalBytes,
          });
          started();
          await this.wait(pollMs);
          status = await model.status();
        }
      }
      doneBytes += sizeOf(status);
    }
    return { state: 'installed', receivedBytes: totalBytes, totalBytes };
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.deps.timers.setTimeout(resolve, ms);
    });
  }

  private publish(progress: VoiceSpeechModels): void {
    if (this.latest !== null && sameProgress(this.latest, progress)) return;
    this.latest = progress;
    for (const { watcher } of this.watchers.values())
      watcher.push({ kind: 'speech-models', ...progress });
  }

  private finish(): void {
    for (const { off } of this.watchers.values()) off();
    this.watchers.clear();
    this.run = null;
  }
}
