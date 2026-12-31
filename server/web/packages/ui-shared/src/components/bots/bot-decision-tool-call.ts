import { BotDecisionIdSchema } from '@canopy/protocol/canopy-core';
import { isDispatchActionToolName } from '../chat/tool-display';

const OPENING_ACTIONS: ReadonlySet<unknown> = new Set([
  'bots.decision.open',
  'bots.decision.replace',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function openedDecisionId(output: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result))
    return null;
  const { decision } = parsed.result;
  if (!isRecord(decision)) return null;
  const id = BotDecisionIdSchema.safeParse(decision.decisionId);
  return id.success ? id.data : null;
}

export function readBotDecisionOpenToolCall(
  toolName: string,
  input: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
  trustedMcpNamespace: string,
): string | null {
  if (!result || result.isError) return null;
  if (!isDispatchActionToolName(toolName, { trustedMcpNamespace })) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.action)) return null;
  if (!OPENING_ACTIONS.has(parsed.action.type)) return null;
  return openedDecisionId(result.output);
}
