import type { ChatHostDiagnosticsPort } from '@canopy/core-runtime/node/chat/host/diagnostics';

export interface DaemonDelegationActivity {
  set(owner: string, sessionKey: string, live: number, queued?: number): void;
  hasLiveDelegations(sessionKey?: string): boolean;
}

export function createDaemonDelegationActivity(): DaemonDelegationActivity {
  const owners = new Map<
    string,
    { sessionKey: string; live: number; queued: number }
  >();
  return {
    set(owner, sessionKey, live, queued = 0) {
      if (live > 0 || queued > 0)
        owners.set(owner, { sessionKey, live, queued });
      else owners.delete(owner);
    },
    hasLiveDelegations(sessionKey) {
      for (const entry of owners.values())
        if (
          (sessionKey === undefined || entry.sessionKey === sessionKey) &&
          entry.live + entry.queued > 0
        )
          return true;
      return false;
    },
  };
}

export interface DaemonChatHostDiagnosticsOptions {
  readonly delegations: Pick<DaemonDelegationActivity, 'hasLiveDelegations'>;
  readonly writeLine?: (line: string) => void;
}

function writeStderrLine(line: string): void {
  process.stderr.write(line);
}

function warnLine(message: string, detail: unknown): string {
  const details = detail instanceof Error ? String(detail) : detail;
  try {
    return `${JSON.stringify(
      detail === undefined
        ? { level: 'warn', message }
        : { level: 'warn', message, details },
    )}\n`;
  } catch {
    return `${JSON.stringify({ level: 'warn', message, details: '[unserializable]' })}\n`;
  }
}

export function writeDaemonWarning(
  message: string,
  detail?: unknown,
  writeLine: (line: string) => void = writeStderrLine,
): void {
  try {
    writeLine(warnLine(message, detail));
  } catch {}
}

export function createDaemonChatHostDiagnosticsPort(
  options: DaemonChatHostDiagnosticsOptions,
): ChatHostDiagnosticsPort {
  const { delegations, writeLine } = options;
  return {
    warn: (message, detail) => {
      writeDaemonWarning(message, detail, writeLine);
    },
    hasLiveDelegations: (sessionKey) =>
      delegations.hasLiveDelegations(sessionKey),
  };
}
