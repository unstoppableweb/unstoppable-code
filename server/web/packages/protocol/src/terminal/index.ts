export type TerminalKind = 'shell' | 'script' | 'claude-code' | 'claude-worker';

export type TerminalShellProfileId =
  | 'default'
  | 'zsh'
  | 'bash'
  | 'cmd'
  | 'powershell'
  | 'git-bash';

export interface TerminalShellProfile {
  id: TerminalShellProfileId;
  label: string;
  isDefault: boolean;
}

export type TerminalPresetIcon =
  | { kind: 'character'; value: string }
  | {
      kind: 'image';
      lightDataUrl?: string;
      darkDataUrl?: string;
    };

export interface TerminalPreset {
  id: string;
  name: string;
  terminalProfileId: TerminalShellProfileId;
  command: string;
  enabled: boolean;
  icon?: TerminalPresetIcon;
}

export interface ManagedTerminalCommand {
  executable: string;
  args: string[];
  env?: Record<string, string>;
  pathPrepend?: string[];
  title: string;
  kind: Exclude<TerminalKind, 'shell'>;
  focusOnSpawn?: boolean;
  chatId?: string;
  sessionKey?: string;
}

export interface TerminalSession {
  id: string;
  projectId: string;
  worktreeId: string;
  shell: string;
  shellBasename: string;
  cwd: string;
  createdAt: number;
  running?: boolean;
  processName?: string | null;
  initialCommand?: string;
  kind?: TerminalKind;
  focusOnSpawn?: boolean;
  title?: string;
  chatId?: string;
  sessionKey?: string;
}

export interface TerminalGroup {
  id: string;
  terminalIds: string[];
  focusedTerminalId: string;
  splitSizes: number[];
}

export interface WorktreeTerminalState {
  version: 1;
  groups: TerminalGroup[];
  activeGroupId: string | null;
}

export interface WorktreeTerminalLayoutState {
  drawerCollapsed: boolean;
  groups: TerminalGroup[];
  activeGroupId: string | null;
  nextGroupOrdinal: number;
  groupOrdinals: Record<string, number>;
  terminalCustomNames: Record<string, string>;
  groupCustomNames: Record<string, string>;
}

export interface PersistedTerminalEntry {
  session: TerminalSession;
  scrollbackLines: string[];
  exitCode: number | null;
  signal: string | null;
}

export interface PersistedWorktreeTerminalStateFile extends WorktreeTerminalLayoutState {
  version: 1;
  terminals: PersistedTerminalEntry[];
}

export interface TerminalSpawnRequest {
  relativeCwd?: string;
  projectId: string;
  worktreeId: string;
  selectedRepoId?: string;
  terminalProfileId?: TerminalShellProfileId;
  initialCommand?: string;
  cols: number;
  rows: number;
  managedCommand?: ManagedTerminalCommand;
}

export interface TerminalAttachRequest {
  terminalId: string;
  fromSeq?: number;
  takeover?: true;
}

export interface TerminalAttachResponse {
  session: TerminalSession;
  replay: Uint8Array;
  seq: number;
  history?: TerminalRecordHistoryStatus;
}

export interface TerminalWriteRequest {
  terminalId: string;
  data: string;
  idempotencyKey?: string;
  settled?: true;
}

export type TerminalWriteDisposition = 'written' | 'already_written';

export interface TerminalResizeRequest {
  terminalId: string;
  cols: number;
  rows: number;
}

export interface TerminalKillRequest {
  terminalId: string;
  scope?: { projectId: string; worktreeId: string };
}

export interface TerminalRestoreRequest {
  terminalId: string;
  cols: number;
  rows: number;
}

export interface LoadWorktreeTerminalStateRequest {
  projectId: string;
  worktreeId: string;
  historyStatusOnly?: boolean;
  historyConfirmationOnly?: boolean;
  retainedViewToken?: string;
}

export type TerminalRecordHistoryStatus =
  | { status: 'available' }
  | { status: 'unavailable'; reason: 'background_service' };

export interface LoadWorktreeTerminalStateResponse extends WorktreeTerminalLayoutState {
  terminals: PersistedTerminalEntry[];
  liveTerminalIds: string[];
  history?: TerminalRecordHistoryStatus;
  historyHeld?: boolean;
  historyRefreshSupported?: boolean;
  viewToken?: string;
}

export interface SaveWorktreeTerminalStateRequest extends WorktreeTerminalLayoutState {
  projectId: string;
  worktreeId: string;
  viewToken?: string;
  forgetTerminalIds?: string[];
  clearedTerminalNames?: string[];
}

export interface TerminalOutputEvent {
  projectId: string;
  worktreeId: string;
  terminalId: string;
  data: Uint8Array;
  seq: number;
}

export interface TerminalExitEvent {
  projectId: string;
  worktreeId: string;
  terminalId: string;
  kind?: TerminalKind;
  exitCode: number | null;
  signal: string | null;
}

export const TERMINAL_WORKTREE_CLEANUP_SIGNAL = 'worktree-cleanup';
export const TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL = 'app-managed-cleanup';
export const TERMINAL_SHELL_UNAVAILABLE_PREFIX = 'Terminal shell unavailable: ';
export const TERMINAL_USER_CLOSE_SIGNAL = 'user-close';
export const TERMINAL_CONNECTION_LOST_SIGNAL = 'connection-lost';
export const TERMINAL_SANDBOX_ASLEEP_SIGNAL = 'sandbox-asleep';

export interface TerminalRunningChangedEvent {
  projectId: string;
  worktreeId: string;
  terminalId: string;
  kind?: TerminalKind;
  running: boolean;
  processName: string | null;
  interruptedByUser?: boolean;
  exitCode?: number | null;
}

export const TERMINAL_CUSTOM_NAME_MAX_LENGTH = 64;

export const TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES = 5000;

export const DEFAULT_TERMINAL_DRAWER_COLLAPSED = true;

export const DEFAULT_TERMINAL_DRAWER_HEIGHT = 300;

export const MIN_TERMINAL_DRAWER_HEIGHT = 180;

export const MAX_TERMINAL_DRAWER_HEIGHT = 600;

export const DEFAULT_TERMINAL_DRAWER_ACTIVE_TAB_ID = 'terminal';
