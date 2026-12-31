export interface ClaudeProcessHostSpawnRequest {
  type: 'spawn';
  requestId: string;
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  captureStderr?: boolean;
}

export interface ClaudeProcessHostStdinRequest {
  type: 'stdin';
  requestId: string;
  dataBase64: string;
}

export interface ClaudeProcessHostStdinEndRequest {
  type: 'stdin-end';
  requestId: string;
}

export interface ClaudeProcessHostKillRequest {
  type: 'kill';
  requestId: string;
  signal: NodeJS.Signals;
}

export interface ClaudeProcessHostStdoutAckRequest {
  type: 'stdout-ack';
  requestId: string;
  bytes: number;
}

export interface ClaudeProcessHostShutdownRequest {
  type: 'shutdown';
}

export type ClaudeProcessHostRequest =
  | ClaudeProcessHostSpawnRequest
  | ClaudeProcessHostStdinRequest
  | ClaudeProcessHostStdinEndRequest
  | ClaudeProcessHostKillRequest
  | ClaudeProcessHostStdoutAckRequest
  | ClaudeProcessHostShutdownRequest;

export const CLAUDE_PROCESS_HOST_STDOUT_WINDOW_BYTES = 64 * 1024;

export const CLAUDE_STDOUT_IN_FLIGHT_LIMIT_BYTES =
  4 * CLAUDE_PROCESS_HOST_STDOUT_WINDOW_BYTES;

export const CLAUDE_RECEIPT_READ_AHEAD_BYTES =
  16 * CLAUDE_PROCESS_HOST_STDOUT_WINDOW_BYTES;

export type ClaudeProcessHostResponse =
  | {
      type: 'started';
      requestId: string;
      pid: number;
      startedAtMs: number;
    }
  | { type: 'stdout'; requestId: string; dataBase64: string }
  | { type: 'stderr'; requestId: string; dataBase64: string }
  | {
      type: 'exit';
      requestId: string;
      code: number | null;
      signal: NodeJS.Signals | null;
    }
  | {
      type: 'error';
      requestId: string;
      message: string;
      exitPending?: true;
    }
  | { type: 'shutdown-complete' };
