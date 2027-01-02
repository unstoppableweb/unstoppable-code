import type {
  LoadWorktreeTerminalStateRequest,
  LoadWorktreeTerminalStateResponse,
  SaveWorktreeTerminalStateRequest,
  TerminalAttachRequest,
  TerminalAttachResponse,
  TerminalExitEvent,
  TerminalKillRequest,
  TerminalOutputEvent,
  TerminalPreset,
  TerminalResizeRequest,
  TerminalRestoreRequest,
  TerminalRunningChangedEvent,
  TerminalSession,
  TerminalShellProfile,
  TerminalShellProfileId,
  TerminalSpawnRequest,
  TerminalWriteDisposition,
  TerminalWriteRequest,
} from '@canopy/protocol/terminal';

import type {
  CanopyErrorPayload,
  CanopyWorkspaceScope,
  CoreClientWindowRight,
  CoreClientWindowTicket,
  WorkerTerminalAttachParams,
  WorkerTerminalResizeParams,
  WorkerTerminalWriteParams,
} from '@canopy/protocol/canopy-core';

export type { TerminalDrawerPreferences } from '@canopy/protocol/preferences';

export type {
  LoadWorktreeTerminalStateRequest,
  LoadWorktreeTerminalStateResponse,
  TerminalRecordHistoryStatus,
  ManagedTerminalCommand,
  PersistedTerminalEntry,
  PersistedWorktreeTerminalStateFile,
  SaveWorktreeTerminalStateRequest,
  TerminalAttachRequest,
  TerminalAttachResponse,
  TerminalExitEvent,
  TerminalGroup,
  TerminalKillRequest,
  TerminalKind,
  TerminalOutputEvent,
  TerminalPreset,
  TerminalPresetIcon,
  TerminalResizeRequest,
  TerminalRestoreRequest,
  TerminalRunningChangedEvent,
  TerminalSession,
  TerminalShellProfile,
  TerminalShellProfileId,
  TerminalSpawnRequest,
  TerminalWriteDisposition,
  TerminalWriteRequest,
  WorktreeTerminalLayoutState,
  WorktreeTerminalState,
} from '@canopy/protocol/terminal';

export {
  DEFAULT_TERMINAL_DRAWER_ACTIVE_TAB_ID,
  DEFAULT_TERMINAL_DRAWER_COLLAPSED,
  DEFAULT_TERMINAL_DRAWER_HEIGHT,
  MAX_TERMINAL_DRAWER_HEIGHT,
  MIN_TERMINAL_DRAWER_HEIGHT,
  TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
  TERMINAL_CUSTOM_NAME_MAX_LENGTH,
  TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES,
  TERMINAL_USER_CLOSE_SIGNAL,
  TERMINAL_WORKTREE_CLEANUP_SIGNAL,
} from '@canopy/protocol/terminal';

export interface TerminalApi {
  listProfiles(): Promise<TerminalShellProfile[]>;
  getSettings(): Promise<TerminalSettings>;
  updateSettings(
    request: UpdateTerminalSettingsRequest,
  ): Promise<UpdateTerminalSettingsResponse>;
  spawn(request: TerminalSpawnRequest): Promise<TerminalSession>;
  restore(request: TerminalRestoreRequest): Promise<TerminalSession>;
  attach(request: TerminalAttachRequest): Promise<TerminalAttachResponse>;
  write(request: TerminalWriteRequest): Promise<TerminalWriteDisposition>;
  resize(request: TerminalResizeRequest): Promise<void>;
  kill(request: TerminalKillRequest): Promise<void>;
  loadWorktreeState(
    request: LoadWorktreeTerminalStateRequest,
  ): Promise<LoadWorktreeTerminalStateResponse>;
  saveWorktreeState(request: SaveWorktreeTerminalStateRequest): Promise<void>;
  list(): Promise<TerminalSession[]>;
  onSpawned(listener: (session: TerminalSession) => void): () => void;
  onOutput(listener: (event: TerminalOutputEvent) => void): () => void;
  onOutputProgress(
    listener: (event: TerminalOutputProgressEvent) => void,
  ): () => void;
  onExit(listener: (event: TerminalExitEvent) => void): () => void;
  onRunningChanged(
    listener: (event: TerminalRunningChangedEvent) => void,
  ): () => void;
}

export interface TerminalWindowDaemonEndpoint {
  readonly kind: 'socket' | 'pipe';
  readonly path: string;
  readonly auth: {
    readonly secret: string | Uint8Array;
    readonly dataRootHash: string;
  };
  readonly maxFrameBytes?: number;
}

export interface TerminalWindowConnectResponse {
  readonly windowInstanceId: string;
  readonly endpoint: TerminalWindowDaemonEndpoint;
  readonly runtime: {
    readonly runtimeId: string;
    readonly daemonEpoch: string;
  };
  readonly ticket: CoreClientWindowTicket;
  readonly expiresAt: string;
}

export interface TerminalWindowRouteRequest {
  readonly terminalId: string;
}

export type TerminalWindowConnectRequest = TerminalWindowRouteRequest;

export interface TerminalWindowReconnectRequest {
  readonly reconnect: true;
}

export interface TerminalWindowInputSettledRequest extends TerminalWindowRouteRequest {
  readonly inputSettled: true;
}

export type TerminalOutputProgressEvent = Pick<
  TerminalOutputEvent,
  'projectId' | 'worktreeId' | 'terminalId' | 'seq'
>;

export interface TerminalWindowRouteResponse {
  readonly scope: CanopyWorkspaceScope;
  readonly terminalId: string;
  readonly rights: readonly CoreClientWindowRight[];
  readonly session: TerminalSession;
}

export type TerminalWindowReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: CanopyErrorPayload };

export interface TerminalWindowStream {
  next(): Promise<
    { readonly done: true } | { readonly done: false; readonly value: unknown }
  >;
  close(): Promise<void>;
}

export type TerminalWindowStreamOpen =
  | { readonly ok: true; readonly stream: TerminalWindowStream }
  | { readonly ok: false; readonly error: CanopyErrorPayload };

export interface TerminalWindowApi {
  connect(request: TerminalWindowConnectRequest): Promise<boolean>;
  route(
    request: TerminalWindowRouteRequest,
  ): Promise<TerminalWindowRouteResponse | null>;
  release(request: TerminalWindowRouteRequest): Promise<void>;
  attach(params: WorkerTerminalAttachParams): Promise<TerminalWindowStreamOpen>;
  write(
    params: WorkerTerminalWriteParams,
    afterRelay?: boolean,
  ): Promise<TerminalWindowReply>;
  resize(params: WorkerTerminalResizeParams): Promise<TerminalWindowReply>;
  onClosed(listener: () => void): () => void;
  close(): Promise<void>;
}

export interface TerminalSettings {
  revision: number;
  disabledTerminalShellProfileIds: TerminalShellProfileId[];
  terminalPresets: TerminalPreset[];
}

export interface UpdateTerminalSettingsRequest {
  expectedRevision: number;
  disabledTerminalShellProfileIds: TerminalShellProfileId[];
  terminalPresets: TerminalPreset[];
  idempotencyKey: string;
}

export type UpdateTerminalSettingsResponse =
  | { ok: true; settings: TerminalSettings }
  | {
      ok: false;
      error: { code: 'conflict'; message: string; settings: TerminalSettings };
    }
  | { ok: false; error: { code: 'invalid'; message: string } };

export interface TerminalTaskScope {
  projectId: string;
  worktreeId: string;
}

export interface TerminalTaskSpawnRequest extends TerminalTaskScope {
  selectedRepoId?: string;
  relativeCwd?: string;
  terminalProfileId?: TerminalShellProfileId;
  cols: number;
  rows: number;
}

export interface TerminalTaskEntry extends TerminalTaskScope {
  id: string;
  shellBasename: string;
  createdAt: number;
  running?: boolean;
}

export interface TerminalTaskTarget extends TerminalTaskScope {
  terminalId: string;
}

export interface TerminalTaskWriteRequest extends TerminalTaskTarget {
  data: string;
  idempotencyKey?: string;
}

export interface TerminalTaskResizeRequest extends TerminalTaskTarget {
  cols: number;
  rows: number;
}

export interface TerminalTaskReadOutputRequest extends TerminalTaskTarget {
  fromSeq: number;
}

export interface TerminalTaskReadOutputResponse {
  data: Uint8Array;
  nextSeq: number;
  truncatedBefore: boolean;
  exited: boolean;
}
