import { bounded, type HostSend } from './host-cdp';
import { requestPiercedDocument } from './pierced-document';

const DOM_TRACKING_IDLE_MS = 5_000;

export const DOM_TRACKING_ESTABLISH_MS = 4_000;
export const DOM_TRACKING_TOGGLE_MS = 1_000;

type DomTrackingState = 'on' | 'off';

export interface DomTrackingDeps {
  send: HostSend;
  sessions(): string[];
  onReleased(): void;
}

export class DomTracking {
  private readonly streaming = new Set<string>();

  private readonly established = new Set<string>();

  private readonly generations = new Map<string, number>();

  public get state(): DomTrackingState {
    return this.streaming.size > 0 ? 'on' : 'off';
  }

  private activity = 0;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private transition: Promise<void> = Promise.resolve();

  private disposed = false;

  private releasing = false;

  private readonly establishing = new Map<
    string,
    { generation: number; promise: Promise<void> }
  >();

  public constructor(private readonly deps: DomTrackingDeps) {}

  public begin(): () => void {
    this.activity += 1;
    this.cancelRelease();
    let ended = false;
    return (): void => {
      if (ended) return;
      ended = true;
      this.activity = Math.max(0, this.activity - 1);
      this.scheduleRelease();
    };
  }

  public pending(): Promise<void> | undefined {
    return this.releasing ? this.transition : undefined;
  }

  public noteStreaming(sessionId: string): void {
    if (this.disposed) return;
    this.streaming.add(sessionId);
    this.scheduleRelease();
  }

  public stopStreaming(sessionId: string): void {
    this.invalidateSession(sessionId);
    this.streaming.delete(sessionId);
  }

  public invalidateSession(sessionId: string): void {
    this.generations.set(sessionId, this.generation(sessionId) + 1);
    this.established.delete(sessionId);
  }

  private generation(sessionId: string): number {
    return this.generations.get(sessionId) ?? 0;
  }

  public capture(): (sessions: Iterable<string>) => void {
    const generations = new Map(
      this.deps.sessions().map((id) => [id, this.generation(id)]),
    );
    return (sessions: Iterable<string>): void => {
      if (this.disposed) return;
      for (const id of Array.from(sessions)) {
        if (generations.get(id) === this.generation(id))
          this.established.add(id);
      }
    };
  }

  public async establish(): Promise<void> {
    const end = this.begin();
    try {
      await this.transition;
      if (this.disposed) return;
      const missing = this.deps
        .sessions()
        .filter((id) => !this.established.has(id));
      if (missing.length > 0) this.deps.onReleased();
      await Promise.all(missing.map((id) => this.pushDocument(id)));
    } finally {
      end();
    }
  }

  private pushDocument(sessionId: string): Promise<void> {
    const generation = this.generation(sessionId);
    const pending = this.establishing.get(sessionId);
    if (pending?.generation === generation) return pending.promise;
    this.noteStreaming(sessionId);
    const promise = bounded(
      requestPiercedDocument((method, params) =>
        this.deps.send(method, params, sessionId),
      ),
      DOM_TRACKING_ESTABLISH_MS,
    )
      .then(
        (): void => {
          if (!this.disposed && this.generation(sessionId) === generation)
            this.established.add(sessionId);
        },
        (): void => {},
      )
      .finally(() => {
        if (this.establishing.get(sessionId)?.promise === promise)
          this.establishing.delete(sessionId);
      });
    this.establishing.set(sessionId, { generation, promise });
    return promise;
  }

  public dispose(): void {
    this.disposed = true;
    this.cancelRelease();
    this.established.clear();
    this.streaming.clear();
  }

  private cancelRelease(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleRelease(): void {
    this.cancelRelease();
    if (this.activity > 0 || this.disposed || this.state === 'off') return;
    const timer = setTimeout(() => {
      this.timer = undefined;
      if (this.activity > 0 || this.disposed) return;
      this.releasing = true;
      this.transition = this.transition
        .then(() => this.release())
        .finally(() => {
          this.releasing = false;
        });
    }, DOM_TRACKING_IDLE_MS);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.timer = timer;
  }

  private async release(): Promise<void> {
    if (this.state === 'off' || this.disposed) return;
    const sessions = Array.from(this.streaming);
    for (const id of sessions) this.stopStreaming(id);
    await Promise.all(
      sessions.map(async (sessionId) => {
        await bounded(
          this.deps.send('DOM.disable', {}, sessionId),
          DOM_TRACKING_TOGGLE_MS,
        ).catch(() => undefined);
        await bounded(
          this.deps.send('DOM.enable', { includeWhitespace: 'all' }, sessionId),
          DOM_TRACKING_TOGGLE_MS,
        ).catch(() => undefined);
      }),
    );
    this.deps.onReleased();
  }
}
