/**
 * The per-call Bot mode check for harnesses whose authorizers run in main
 * (CAN-10173 R9): Cursor, and later Copilot and OpenCode. Each Claude-shaped
 * op of a call passes the session's bound gate before the call's own policy
 * (plan mode, Full Access, any card), and again after an allow, since the
 * mode may have been lowered while a card was up or the allow came from a
 * mode change. The first refusal denies the call; the turn continues.
 */

/** One Claude-shaped operation of a provider tool call. */
export interface BotModeToolOp {
  readonly tool: string;
  readonly input: unknown;
  /**
   * The harness's id for this tool use (CAN-10415): with one, a call the
   * mode holds becomes an approval request; without, it is refused.
   */
  readonly toolUseId?: string;
}

/**
 * The one op a provider request with several effects is decided as
 * (CAN-10459): input `{ ops: BotModeToolOp[] }`, classed by the gate as its
 * strictest op, so the request gets one row, one grant and one claim.
 * Claude never names a tool this.
 */
export const BOT_MODE_REQUEST_TOOL = 'CodexRequest';

/** The approval session's bound gate (`botModeToolRefusal`). */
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

/** Fixed text when the check itself fails: never echoes input. */
export const BOT_MODE_CHECK_FAILED_MESSAGE =
  "This Bot's mode couldn't be checked, so nothing ran. Don't retry it or work around it; continue with work that doesn't depend on it, or end your turn.";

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

/**
 * Runs `run` only when every op passes the gate, and re-checks every op
 * after `run` allows. A refusal, or a throw from the gate, is a deny with
 * the gate's fixed text.
 */
export async function withBotModeCheck<Outcome extends BotModeCallOutcome>(
  approval: BotModeCallApproval,
  ops: readonly BotModeToolOp[],
  run: () => Promise<Outcome>,
): Promise<Outcome | { decision: 'deny'; message: string; stopTurn?: true }> {
  const before = await firstRefusal(approval, ops);
  if (before !== null) return { decision: 'deny', message: before };
  const outcome = await run();
  // An allow that also stops the turn may still run: check it again too.
  if (outcome.decision !== 'allow') return outcome;
  const after = await firstRefusal(approval, ops);
  if (after === null) return outcome;
  return outcome.stopTurn === true
    ? { decision: 'deny', message: after, stopTurn: true }
    : { decision: 'deny', message: after };
}
