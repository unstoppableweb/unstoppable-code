import { isDispatchActionToolName } from '../chat/tool-display';

const PROPOSAL_ID =
  /bot_proposal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The proposal a successful bots.propose DispatchAction call made, or null
 * (CAN-8133). Only the ID is read here; the host reads the proposal itself
 * and checks it belongs to the chat showing the card.
 */
export function readBotProposalToolCall(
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
  if (parsed.action.type !== 'bots.propose') return null;
  return PROPOSAL_ID.exec(result.output)?.[0] ?? null;
}
