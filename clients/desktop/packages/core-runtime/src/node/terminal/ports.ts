import type {
  ManagedTerminalCommand,
  PersistedTerminalEntry,
  TerminalAttachResponse,
  TerminalExitEvent,
  TerminalOutputEvent,
  TerminalRunningChangedEvent,
  TerminalSession,
  TerminalShellProfile,
  TerminalShellProfileId,
} from '@canopy/protocol/terminal';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import type { ResolvedTerminalShell, TerminalShells } from './shells';

export type TerminalEnvironment = Record<string, string | undefined>;

export interface TerminalWorktreeScope {
  projectId: string;
  worktreeId: string;
}

export interface TerminalDisposable {
  dispose(): void;
}

export interface TerminalPty {
  readonly pid: number;
  readonly process: string;
  onData(listener: (data: string) => void): TerminalDisposable;
  onExit(
    listener: (event: { exitCode: number; signal?: number }) => void,
  ): TerminalDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface TerminalPtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: TerminalEnvironment;
  useConpty?: boolean;
}

export interface TerminalPtyPort {
  spawn(
    file: string,
    args: string[],
    options: TerminalPtySpawnOptions,
  ): TerminalPty;
}

export interface TerminalShellHostPort {
  platform(): PlatformOperatingSystem | null;
  linuxLoginShellsSupported(): boolean;
  accountShell(): Promise<string | undefined>;
  findOnPath(name: string): string | null;
  windowsGitBash(): string | null;
  variable(name: string): string | undefined;
}

export interface TerminalEnvironmentPort {
  base(): TerminalEnvironment;
  worktree(projectId: string, worktreeId: string): TerminalEnvironment;
  variable(name: string): string | undefined;
}

export interface TerminalWorkspacePort {
  worktreeCwd(projectId: string, worktreeId: string, repoId?: string): string;
  assertStartAllowed(projectId: string, worktreeId: string): void;
}

export interface TerminalResourceHandle {
  unregister(): void;
}

export interface TerminalResourcePort {
  register(session: TerminalSession, pid: number): TerminalResourceHandle;
}

export interface TerminalPersistencePort {
  registerLiveSession(session: TerminalSession): void;
  appendTerminalOutput(
    projectId: string,
    worktreeId: string,
    terminalId: string,
    chunk: Buffer,
  ): void;
  markTerminalExited(
    projectId: string,
    worktreeId: string,
    terminalId: string,
    exitCode: number | null,
    signal: string | null,
  ): void;
  getPersistedTerminalEntry(terminalId: string): PersistedTerminalEntry | null;
}

export interface TerminalProcessPort {
  killWindowsTree(pid: number, onFailure: () => void): void;
  drainOwned(pid: number, isOwned: () => boolean): Promise<void>;
  lowerPriority(pid: number): void;
  probe(
    file: string,
    args: string[],
    timeoutMs: number,
  ): Promise<string | null>;
}

export interface TerminalLogPort {
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface TerminalEngineHost {
  shells: TerminalShells;
  pty: TerminalPtyPort;
  environment: TerminalEnvironmentPort;
  workspace: TerminalWorkspacePort;
  resources: TerminalResourcePort;
  persistence: TerminalPersistencePort;
  processes: TerminalProcessPort;
  log: TerminalLogPort;
}

export interface TerminalCreateRequest extends TerminalWorktreeScope {
  cols: number;
  rows: number;
  repoId?: string;
  managedCommand?: ManagedTerminalCommand;
  cwd?: string;
  profileId?: TerminalShellProfileId;
  shell?: ResolvedTerminalShell;
  initialCommand?: string;
  environment?: TerminalEnvironment;
  exactEnvironment?: boolean;
}

export interface TerminalRestoreRequest {
  terminalId: string;
  cols: number;
  rows: number;
  environment?: TerminalEnvironment;
  shell?: ResolvedTerminalShell;
}

export interface TerminalAttachmentItem {
  attachmentId: string;
  terminalId: string;
  fromOffset: number;
  toOffset: number;
  data: Uint8Array;
  truncatedBefore: boolean;
  exit: TerminalExitEvent | null;
}

export type TerminalAttachmentOutcome = 'completed' | 'cancelled';

export interface TerminalAttachmentEnd {
  attachmentId: string;
  terminalId: string;
  outcome: TerminalAttachmentOutcome;
  offset: number;
}

export interface TerminalAttachmentSink {
  item(item: TerminalAttachmentItem): void;
  end(end: TerminalAttachmentEnd): void;
}

export interface TerminalAttachmentRequest {
  terminalId: string;
  fromOffset: number;
  maxReplayBytes?: number;
  sink: TerminalAttachmentSink;
}

export interface TerminalAttachment {
  attachmentId: string;
  session: TerminalSession;
}

export type TerminalOutputProgress = Omit<TerminalOutputEvent, 'data'>;

export type TerminalStatusTarget = Pick<
  TerminalOutputEvent,
  'projectId' | 'worktreeId' | 'terminalId'
>;

export type TerminalInterruptHint = TerminalStatusTarget & {
  readonly repeated?: boolean;
};

export type WorkerTerminalRendererEvent =
  | { type: 'spawned'; payload: TerminalSession }
  | { type: 'output'; payload: TerminalOutputEvent }
  | { type: 'exit'; payload: TerminalExitEvent }
  | { type: 'runningChanged'; payload: TerminalRunningChangedEvent };

export type WorkerTerminalStatusEvent =
  | { type: 'firstOutput'; payload: TerminalStatusTarget }
  | { type: 'interruptHint'; payload: TerminalInterruptHint }
  | { type: 'outputProgress'; payload: TerminalOutputProgress };

export type WorkerTerminalEvent =
  | WorkerTerminalRendererEvent
  | WorkerTerminalStatusEvent;

export type WorkerTerminalEventType = WorkerTerminalEvent['type'];

export type WorkerTerminalRendererEventType =
  WorkerTerminalRendererEvent['type'];

export type WorkerTerminalEventListener = (event: WorkerTerminalEvent) => void;

export interface TerminalKillAllOptions {
  readonly reason: 'app-quit' | 'fatal-exit';
}

export interface WorkerTerminalPort {
  create(request: TerminalCreateRequest): TerminalSession;
  restore(request: TerminalRestoreRequest): TerminalSession;
  list(): TerminalSession[];
  get(terminalId: string): TerminalSession | null;
  replay(terminalId: string): TerminalAttachResponse;
  attach(request: TerminalAttachmentRequest): TerminalAttachment;
  acknowledgeAttachment(attachmentId: string, offset: number): void;
  releaseAttachment(attachmentId: string): void;
  replayText(terminalId: string): string | null;
  write(terminalId: string, data: string): void;
  resize(terminalId: string, cols: number, rows: number): void;
  kill(terminalId: string, options?: { signal?: string | null }): void;
  killWorktree(scope: TerminalWorktreeScope): void;
  killAll(options?: TerminalKillAllOptions): void;
  release(terminalId: string): Promise<void>;
  releaseWorktree(scope: TerminalWorktreeScope): Promise<void>;
  hasLiveTerminals(scope: TerminalWorktreeScope): boolean;
  runningWorktrees(): TerminalWorktreeScope[];
  lowerPriority(terminalId: string): void;
  profiles(): TerminalShellProfile[];
  defaultShellBasename(): string;
  prewarmShell(): Promise<void>;
  setEventSink(sink: WorkerTerminalEventListener): void;
  addEventListener(listener: WorkerTerminalEventListener): () => void;
}
