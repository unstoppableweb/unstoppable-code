import type {
  ManagedTerminalCommand,
  TerminalSession,
} from '@canopy/protocol/terminal';
import type { TerminalEnvironment } from '../ports';
import type { ResolvedTerminalShell } from '../shells';

export interface TerminalHostLaunch {
  projectId: string;
  worktreeId: string;
  root: string;
  cwd: string;
  environment: TerminalEnvironment;
  exactEnvironment?: boolean;
  shell: ResolvedTerminalShell;
  managedCommand?: ManagedTerminalCommand;
  initialCommand?: string;
  persist?: boolean;
  watchInterrupt?: boolean;
}

export type TerminalHostRequest =
  | {
      op: 'create';
      launch: TerminalHostLaunch;
      cols: number;
      rows: number;
    }
  | {
      op: 'restore';
      terminalId: string;
      cols: number;
      rows: number;
      recreate?: TerminalHostLaunch & { scrollback: string };
    }
  | { op: 'write'; terminalId: string; data: string }
  | { op: 'resize'; terminalId: string; cols: number; rows: number }
  | { op: 'kill'; terminalId: string; signal?: string }
  | { op: 'release'; terminalId: string; signal?: string }
  | { op: 'list' }
  | {
      op: 'attach';
      attachmentId: string;
      terminalId: string;
      fromOffset: number;
      maxReplayBytes?: number;
    }
  | { op: 'acknowledge'; attachmentId: string; offset: number }
  | { op: 'detach'; attachmentId: string }
  | { op: 'stop' };

export type TerminalHostOperation = TerminalHostRequest['op'];

export interface TerminalHostTerminal {
  lifetimeId?: number;
  session: TerminalSession;
  pid: number | null;
  processGroupMembers?: ReadonlyArray<readonly [number, string]>;
  cols: number;
  rows: number;
  outputOffset: number;
  running: boolean;
  processName: string | null;
}

export type TerminalHostErrorCode =
  | 'notFound'
  | 'invalidState'
  | 'capacity'
  | 'unavailable'
  | 'failed';

export interface TerminalHostError {
  code: TerminalHostErrorCode;
  message: string;
}

export interface TerminalHostExit {
  exitCode: number | null;
  signal: string | null;
}

export interface TerminalHostItem {
  terminalId: string;
  lifetimeId?: number;
  fromOffset: number;
  toOffset: number;
  data: Uint8Array;
  truncatedBefore: boolean;
  exit: TerminalHostExit | null;
}

export type TerminalHostEvent = { lifetimeId?: number } & (
  | {
      type: 'runningChanged';
      terminalId: string;
      running: boolean;
      processName: string | null;
      interruptedByUser?: boolean;
    }
  | ({
      type: 'exit';
      terminalId: string;
      outputOffset?: number;
    } & TerminalHostExit)
);

export type TerminalHostReport = { lifetimeId?: number } & (
  | { type: 'output'; terminalId: string; toOffset: number; data: Uint8Array }
  | { type: 'firstOutput'; terminalId: string; at: number }
  | { type: 'offset'; terminalId: string; outputOffset: number }
  | { type: 'interruptText'; terminalId: string }
);

export interface TerminalHostRequestMessage {
  kind: 'request';
  id: number;
  request: TerminalHostRequest;
}

export interface TerminalHostCancelMessage {
  kind: 'cancel';
  id: number;
}

export type TerminalHostInputMessage =
  | TerminalHostRequestMessage
  | TerminalHostCancelMessage;

export type TerminalHostMessage =
  | { kind: 'ready' }
  | { kind: 'response'; id: number; ok: true; value: unknown }
  | { kind: 'response'; id: number; ok: false; error: TerminalHostError }
  | { kind: 'item'; attachmentId: string; item: TerminalHostItem }
  | {
      kind: 'end';
      attachmentId: string;
      outcome: 'completed' | 'cancelled';
      offset: number;
    }
  | { kind: 'event'; event: TerminalHostEvent }
  | { kind: 'report'; report: TerminalHostReport };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isTerminalHostRequestMessage(
  value: unknown,
): value is TerminalHostRequestMessage {
  return (
    isRecord(value) &&
    value.kind === 'request' &&
    typeof value.id === 'number' &&
    isRecord(value.request) &&
    typeof value.request.op === 'string'
  );
}

export function isTerminalHostCancelMessage(
  value: unknown,
): value is TerminalHostCancelMessage {
  return (
    isRecord(value) &&
    !Array.isArray(value) &&
    value.kind === 'cancel' &&
    typeof value.id === 'number' &&
    Number.isSafeInteger(value.id) &&
    value.id >= 0
  );
}

const HOST_MESSAGE_KINDS = new Set([
  'ready',
  'response',
  'item',
  'end',
  'event',
  'report',
]);

export function isTerminalHostMessage(
  value: unknown,
): value is TerminalHostMessage {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    HOST_MESSAGE_KINDS.has(value.kind)
  );
}
