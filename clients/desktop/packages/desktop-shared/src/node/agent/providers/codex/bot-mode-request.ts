import { randomUUID } from 'node:crypto';
import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import {
  codexBotModeOp,
  type BotModeToolOp,
  type CodexBotModeCall,
} from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import { withBotModeCheck } from '../../../approvals/bot-mode-call';
import type { ApprovalOutcome, ApprovalSessionHandle } from './host-bridge';

export { codexBotModeOp, type CodexBotModeCall };

export async function checkWithBotMode(
  approval: Pick<ApprovalSessionHandle, 'botModeToolRefusal'> | undefined,
  call: CodexBotModeCall,
  checks: readonly ApprovalCheck[],
  run: () => Promise<ApprovalOutcome | undefined>,
): Promise<ApprovalOutcome | undefined> {
  const gate = approval?.botModeToolRefusal?.bind(approval);
  if (gate === undefined) return run();
  const op: BotModeToolOp = {
    ...codexBotModeOp(call, checks),
    toolUseId: `codex:${randomUUID()}`,
  };
  let answered = true;
  const outcome = await withBotModeCheck(
    { botModeToolRefusal: gate },
    [op],
    async (): Promise<ApprovalOutcome> => {
      const result = await run();
      if (result !== undefined) return result;
      answered = false;
      return { decision: 'deny' };
    },
  );
  return answered ? outcome : undefined;
}
