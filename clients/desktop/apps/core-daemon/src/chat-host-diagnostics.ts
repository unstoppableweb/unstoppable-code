import type { ChatHostDiagnosticsPort } from '@canopy/core-runtime/node/chat/host/diagnostics';

/**
 * The daemon's own delegation activity: one entry per delegate owner, by the
 * root chat's session key (`${projectId}/${worktreeId}/${chatId}`), as the
 * desktop's `agents/delegation/activity` counts them. A delegate is live while
 * it holds a slot or waits for one. The daemon runs no delegates yet (Lane 3),
 * so the registry is empty and every answer is a true `false`.
 */
export interface DaemonDelegationActivity {
  /**
   * Records `owner`'s slot holders and queued work for `sessionKey`; zero for
   * both removes the owner.
   */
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
  /** Where a warning line goes; defaults to the daemon's stderr log. */
  readonly writeLine?: (line: string) => void;
}

function writeStderrLine(line: string): void {
  process.stderr.write(line);
}

/** Error causes as text; everything else as given, if it serializes. */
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

/**
 * The daemon's ChatHostDiagnosticsPort: warnings as JSON lines on the daemon
 * log, the same shape as its other warnings, and delegation liveness from the
 * daemon's own registry. A warning never throws.
 */
export function createDaemonChatHostDiagnosticsPort(
  options: DaemonChatHostDiagnosticsOptions,
): ChatHostDiagnosticsPort {
  const writeLine = options.writeLine ?? writeStderrLine;
  const { delegations } = options;
  return {
    warn: (message, detail) => {
      try {
        writeLine(warnLine(message, detail));
      } catch {
        // A diagnostic must not fail the chat work it describes.
      }
    },
    hasLiveDelegations: (sessionKey) =>
      delegations.hasLiveDelegations(sessionKey),
  };
}
