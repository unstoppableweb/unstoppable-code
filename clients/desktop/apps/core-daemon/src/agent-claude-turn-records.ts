import {
  captureClaudeContextSnapshot,
  claudeContextEndTokens,
} from '@canopy/core-runtime/observability/context-usage';
import type {
  ClaudeSessionHostObservabilityPort,
  ClaudeSkillUsageTracker,
} from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import {
  SkillUsageTracker,
  type SkillUseRecorder,
} from '@canopy/desktop-shared/lib/skill-usage-tracker';
import type { DaemonChatTurnAudit } from './chat-turn-run-audit';

type ContextCapture = Parameters<
  ClaudeSessionHostObservabilityPort['captureClaudeContextSnapshot']
>[0];

export interface DaemonClaudeTurnRecordPorts {
  readonly audit: Pick<DaemonChatTurnAudit, 'context'>;
  readonly skills: SkillUseRecorder;
}

export interface DaemonClaudeHostRecords extends Pick<
  ClaudeSessionHostObservabilityPort,
  'captureClaudeContextSnapshot' | 'claudeContextEndTokens'
> {
  createSkillUsageTracker(
    chat: Parameters<SkillUseRecorder['clear']>[0],
  ): ClaudeSkillUsageTracker;
}

export interface DaemonClaudeTurnRecords {
  ofTurn(
    turnRunId: string,
    session: {
      readonly endsWithTurn: boolean;
      readonly startedByPerson: () => Promise<boolean>;
    },
  ): DaemonClaudeHostRecords;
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
    ofTurn: (turnRunId, { endsWithTurn, startedByPerson }) => ({
      claudeContextEndTokens,
      captureClaudeContextSnapshot: (capture) =>
        captureContext(turnRunId, capture),
      createSkillUsageTracker: (chat) =>
        new SkillUsageTracker(chat, {
          recordUse: async (origin, target, isLive): Promise<void> => {
            if (await startedByPerson())
              await ports.skills.recordUse(
                origin,
                target,
                endsWithTurn ? (): boolean => true : isLive,
              );
          },
          clear: (origin, isLive): void => {
            if (!endsWithTurn) ports.skills.clear(origin, isLive);
          },
        }),
    }),
  };
}
