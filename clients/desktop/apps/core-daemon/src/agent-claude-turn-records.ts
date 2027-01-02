import {
  captureClaudeContextSnapshot,
  claudeContextEndTokens,
} from '@canopy/core-runtime/observability/context-usage';
import type { ClaudeSessionHostObservabilityPort } from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import type { DaemonChatTurnAudit } from './chat-turn-run-audit';

type ContextCapture = Parameters<
  ClaudeSessionHostObservabilityPort['captureClaudeContextSnapshot']
>[0];

export interface DaemonClaudeTurnRecordPorts {
  readonly audit: Pick<DaemonChatTurnAudit, 'context'>;
}

export type DaemonClaudeHostRecords = Pick<
  ClaudeSessionHostObservabilityPort,
  'captureClaudeContextSnapshot' | 'claudeContextEndTokens'
>;

export interface DaemonClaudeTurnRecords {
  ofTurn(turnRunId: string): DaemonClaudeHostRecords;
  contextRead(turnRunId: string): Promise<void> | undefined;
}

const CONTEXT_READ_WAIT_MS = 2_000;

export function claudeRecordsAtMost(
  reading: Promise<void>,
  limitMs: number = CONTEXT_READ_WAIT_MS,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, limitMs);
    void reading.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createDaemonClaudeTurnRecords(
  ports: DaemonClaudeTurnRecordPorts,
): DaemonClaudeTurnRecords {
  const reading = new Map<string, Promise<void>>();
  const captureContext = (turnRunId: string, capture: ContextCapture): void => {
    let captured: unknown = null;
    captureClaudeContextSnapshot({
      ...capture,
      onSnapshot: (event) => {
        captured = event;
      },
    });
    const event = capture.summary.then(
      () => captured,
      () => null,
    );
    const over: Promise<void> = event
      .then(() => undefined)
      .finally(() => {
        if (reading.get(turnRunId) === over) reading.delete(turnRunId);
      });
    reading.set(turnRunId, over);
    ports.audit.context(turnRunId, event);
  };
  return {
    contextRead: (turnRunId) => reading.get(turnRunId),
    ofTurn: (turnRunId) => ({
      claudeContextEndTokens,
      captureClaudeContextSnapshot: (capture) =>
        captureContext(turnRunId, capture),
    }),
  };
}
