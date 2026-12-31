import {
  TERMINAL_OUTPUT_INTERRUPTION_DETECTION_TAIL_CHARS,
  terminalOutputIndicatesUserInterruptedTurn,
  type RemoteTerminalKillOutcome,
  type RemoteTerminals,
  type TerminalAttachment,
  type TerminalAttachmentRequest,
  type TerminalCreateRequest,
  type TerminalKillAllOptions,
  type TerminalRestoreRequest,
  type TerminalWorktreeScope,
  type WorkerTerminalEvent,
  type WorkerTerminalEventListener,
  type WorkerTerminalPort,
} from '@canopy/core-runtime/node/terminal';
import type {
  TerminalAttachResponse,
  TerminalSession,
  TerminalShellProfile,
} from '@canopy/protocol/terminal';

export class RoutedWorkerTerminal implements WorkerTerminalPort {
  private daemon: RemoteTerminals | undefined;

  private sink: WorkerTerminalEventListener = (): void => undefined;

  private readonly listeners = new Set<WorkerTerminalEventListener>();

  private readonly inProcessOutput = new Map<string, string | null>();

  public constructor(private readonly engine: WorkerTerminalPort) {
    engine.setEventSink((event) => this.emitInProcess(event));
  }

  private emitInProcess(event: WorkerTerminalEvent): void {
    this.emit(event);
    if (event.type === 'exit') {
      this.inProcessOutput.delete(event.payload.terminalId);
      return;
    }
    if (event.type !== 'output' || event.payload.data.length === 0) return;
    const { projectId, worktreeId, terminalId } = event.payload;
    const target = { projectId, worktreeId, terminalId };
    let tail = this.inProcessOutput.get(terminalId);
    if (tail === undefined) {
      const kind = this.engine.get(terminalId)?.kind;
      tail = kind === 'claude-code' || kind === 'claude-worker' ? '' : null;
      this.inProcessOutput.set(terminalId, tail);
      this.emit({ type: 'firstOutput', payload: target });
    }
    if (tail === null) return;
    const next =
      `${tail}${Buffer.from(event.payload.data).toString('utf8')}`.slice(
        -TERMINAL_OUTPUT_INTERRUPTION_DETECTION_TAIL_CHARS,
      );
    if (!terminalOutputIndicatesUserInterruptedTurn(next)) {
      this.inProcessOutput.set(terminalId, next);
      return;
    }
    this.inProcessOutput.set(terminalId, '');
    this.emit({ type: 'interruptHint', payload: target });
  }

  public hasOutput(terminalId: string): boolean {
    const daemon = this.inDaemon(terminalId);
    if (daemon) return daemon.hasOutput(terminalId);
    return (
      this.inProcessOutput.has(terminalId) ||
      Boolean(this.engine.replayText(terminalId))
    );
  }

  public get daemonTerminals(): RemoteTerminals | undefined {
    return this.daemon;
  }

  public useDaemonTerminals(daemon: RemoteTerminals): void {
    this.daemon = daemon;
  }

  public emit(event: WorkerTerminalEvent): void {
    this.sink(event);
    for (const listener of this.listeners) listener(event);
  }

  private inDaemon(terminalId: string): RemoteTerminals | undefined {
    return this.daemon?.has(terminalId) ? this.daemon : undefined;
  }

  public create(request: TerminalCreateRequest): TerminalSession {
    return this.engine.create(request);
  }

  public restore(request: TerminalRestoreRequest): TerminalSession {
    return this.engine.restore(request);
  }

  public list(): TerminalSession[] {
    return [...this.engine.list(), ...(this.daemon?.list() ?? [])];
  }

  public inProcess(terminalId: string): boolean {
    return !this.inDaemon(terminalId) && this.engine.get(terminalId) !== null;
  }

  public get(terminalId: string): TerminalSession | null {
    return (
      this.inDaemon(terminalId)?.get(terminalId) ?? this.engine.get(terminalId)
    );
  }

  public endingReplay(terminalId: string): TerminalAttachResponse | null {
    return this.daemon?.endingReplay(terminalId) ?? null;
  }

  public replay(terminalId: string): TerminalAttachResponse {
    return (
      this.inDaemon(terminalId)?.replay(terminalId) ??
      this.engine.replay(terminalId)
    );
  }

  public attach(request: TerminalAttachmentRequest): TerminalAttachment {
    if (this.inDaemon(request.terminalId))
      throw new Error(`Terminal not found: ${request.terminalId}`);
    return this.engine.attach(request);
  }

  public acknowledgeAttachment(attachmentId: string, offset: number): void {
    this.engine.acknowledgeAttachment(attachmentId, offset);
  }

  public releaseAttachment(attachmentId: string): void {
    this.engine.releaseAttachment(attachmentId);
  }

  public replayText(terminalId: string): string | null {
    const daemon = this.inDaemon(terminalId);
    return daemon
      ? daemon.replayText(terminalId)
      : this.engine.replayText(terminalId);
  }

  public write(
    terminalId: string,
    data: string,
    canCommit?: () => boolean,
    onNotSent?: () => void,
    onSettled?: (taken: boolean) => void,
  ): void {
    const daemon = this.inDaemon(terminalId);
    if (daemon) {
      daemon.write(terminalId, data, canCommit, onNotSent, onSettled);
      return;
    }
    this.engine.write(terminalId, data);
    onSettled?.(true);
  }

  public resize(
    terminalId: string,
    cols: number,
    rows: number,
    canCommit?: () => boolean,
  ): void {
    const daemon = this.inDaemon(terminalId);
    if (daemon) daemon.resize(terminalId, cols, rows, canCommit);
    else this.engine.resize(terminalId, cols, rows);
  }

  public kill(
    terminalId: string,
    options?: {
      signal?: string | null;
      canCommit?: () => boolean;
      onSettled?: (outcome: RemoteTerminalKillOutcome) => void;
    },
  ): void {
    const daemon = this.inDaemon(terminalId);
    if (daemon)
      daemon.kill(
        terminalId,
        options?.signal,
        options?.canCommit,
        options?.onSettled,
      );
    else {
      this.engine.kill(terminalId, options);
      options?.onSettled?.('closed');
    }
  }

  public killWorktree(scope: TerminalWorktreeScope): void {
    this.engine.killWorktree(scope);
    this.daemon?.killWorktree(scope);
  }

  public killAll(options?: TerminalKillAllOptions): void {
    this.engine.killAll(options);
    void this.daemon?.killAll(options);
  }

  public release(terminalId: string): Promise<void> {
    const daemon = this.inDaemon(terminalId);
    return daemon
      ? daemon.release(terminalId)
      : this.engine.release(terminalId);
  }

  public async releaseWorktree(scope: TerminalWorktreeScope): Promise<void> {
    const results = await Promise.allSettled([
      this.engine.releaseWorktree(scope),
      this.daemon?.releaseWorktree(scope),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  public hasLiveTerminals(scope: TerminalWorktreeScope): boolean {
    return (
      this.engine.hasLiveTerminals(scope) ||
      (this.daemon?.hasLiveTerminals(scope) ?? false)
    );
  }

  public runningWorktrees(): TerminalWorktreeScope[] {
    const seen = new Set<string>();
    return [
      ...this.engine.runningWorktrees(),
      ...(this.daemon?.runningWorktrees() ?? []),
    ].filter(({ projectId, worktreeId }) => {
      const key = `${projectId}\u0000${worktreeId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  public lowerPriority(terminalId: string): void {
    if (!this.inDaemon(terminalId)) this.engine.lowerPriority(terminalId);
  }

  public profiles(): TerminalShellProfile[] {
    return this.engine.profiles();
  }

  public defaultShellBasename(): string {
    return this.engine.defaultShellBasename();
  }

  public prewarmShell(): Promise<void> {
    return this.engine.prewarmShell();
  }

  public setEventSink(sink: WorkerTerminalEventListener): void {
    this.sink = sink;
  }

  public addEventListener(listener: WorkerTerminalEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
