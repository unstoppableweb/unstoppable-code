import {
  applyQuickTurnModel,
  applyQuickTurnThinking,
  noteQuickTurnModel,
} from '@canopy/core-runtime/node/chat/quick-turn';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

const DEFAULT_THINKING = 'high';

export async function applyClaudeQuickTurn(
  session: Pick<AgentSession, 'setModel' | 'setThinkingLevel'>,
  { turnRunId }: Pick<WorkerAgentTurnRunParams, 'turnRunId'>,
  launch: Pick<WorkerAgentTurnLaunch, 'model'>,
  turn: {
    readonly model: string | null;
    readonly quickModel: string | undefined;
  },
): Promise<void> {
  const { quick, thinkingLevel } = launch.model;
  const chat = thinkingLevel ?? DEFAULT_THINKING;
  await applyQuickTurnModel(session, {
    quick: turn.quickModel,
    chat: turn.model ?? undefined,
  });
  await applyQuickTurnThinking(session, quick !== undefined, {
    turn: quick?.thinkingLevel ?? chat,
    chat,
  });
  if (turn.quickModel !== undefined)
    noteQuickTurnModel(turnRunId, turn.quickModel);
}
