import type {
  VoiceCallEvent,
  VoiceSpeechModelFailure,
  VoiceSpeechModels,
} from '@canopy/protocol/remote-control';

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

export interface SpeechModelActions {
  status(): Promise<SpeechModelStatusView>;
  install(): Promise<SpeechModelStatusView>;
}

export interface SpeechModelWatcher {
  readonly key: string;
  push(event: VoiceCallEvent): void;
  onGone(listener: () => void): () => void;
}

export interface SpeechModelPreparerDeps {
  readonly recognition: SpeechModelActions;
  readonly voices: SpeechModelActions;
  readonly timers: {
    setTimeout(callback: () => void, ms: number): unknown;
  };
  log?(message: string, fields?: Record<string, unknown>): void;
}

const POLL_MS = 500;
const STALL_MS = 5 * 60_000;
const STALL_POLLS = Math.ceil(STALL_MS / POLL_MS);

const FAILURE_CODES: Readonly<Record<string, VoiceSpeechModelFailure>> = {
  sourceUnavailable: 'source_unavailable',
  network: 'network',
  checksum: 'checksum',
  storage: 'storage',
};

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
      return {
        failure: status.sourceConfigured ? 'cancelled' : 'source_unavailable',
      };
    case 'unsupported':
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

export class SpeechModelPreparer {
  private readonly watchers = new Map<
    string,
    { watcher: SpeechModelWatcher; off: () => void }
  >();
  private run: Promise<VoiceSpeechModels> | null = null;
  private latest: VoiceSpeechModels | null = null;
  private firstProgress: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SpeechModelPreparerDeps) {}

  async prepare(watcher: SpeechModelWatcher): Promise<VoiceSpeechModels> {
    this.addWatcher(watcher);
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
    this.deps.log?.('[voice-call] Getting the speech models for a phone call', {
      sessions: this.watchers.size,
    });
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
          if (stalled >= STALL_POLLS)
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
          await this.wait(POLL_MS);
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
