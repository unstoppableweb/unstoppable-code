import {
  BOT_MODE_CHECK_FAILED_MESSAGE,
  type BotModeToolOp,
} from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';

export { BOT_MODE_CHECK_FAILED_MESSAGE, type BotModeToolOp };

export interface BotModeCallApproval {
  botModeToolRefusal(
    tool: string,
    input: unknown,
    toolUseId?: string,
  ): Promise<string | null> | null;
}

interface BotModeCallOutcome {
  readonly decision: 'allow' | 'deny';
  readonly message?: string;
  readonly stopTurn?: boolean;
}

async function firstRefusal(
  approval: BotModeCallApproval,
  ops: readonly BotModeToolOp[],
): Promise<string | null> {
  for (const op of ops) {
    let refusal: string | null;
    try {
      refusal = await approval.botModeToolRefusal(
        op.tool,
        op.input,
        op.toolUseId,
      );
    } catch {
      return BOT_MODE_CHECK_FAILED_MESSAGE;
    }
    if (refusal !== null) return refusal;
  }
  return null;
}

export async function withBotModeCheck<Outcome extends BotModeCallOutcome>(
  approval: BotModeCallApproval,
  ops: readonly BotModeToolOp[],
  run: () => Promise<Outcome>,
): Promise<Outcome | { decision: 'deny'; message: string; stopTurn?: true }> {
  const before = await firstRefusal(approval, ops);
  if (before !== null) return { decision: 'deny', message: before };
  const outcome = await run();
  if (outcome.decision !== 'allow') return outcome;
  const after = await firstRefusal(approval, ops);
  if (after === null) return outcome;
  return outcome.stopTurn === true
    ? { decision: 'deny', message: after, stopTurn: true }
    : { decision: 'deny', message: after };
}
