import type { AgentJson } from '@canopy/agent-actions';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const AGENT_WORKTREE_TITLE_NOT_SET =
  "The worktree was created, but its title couldn't be set, so it keeps its generated name.";

export type AgentWorktreeLabelWrite = (request: {
  workspaceId: string;
  worktreeId: string;
  patch: { label: string };
  idempotencyKey: string;
}) => Promise<unknown>;

export async function applyAgentWorktreeTitle(
  title: string | undefined,
  result: AgentJson | undefined,
  write: AgentWorktreeLabelWrite,
  idempotencyKey: string,
): Promise<AgentJson | undefined> {
  if (
    title === undefined ||
    result === undefined ||
    result === null ||
    typeof result !== 'object' ||
    Array.isArray(result)
  )
    return result;
  const { workspaceId, worktreeId } = result;
  if (typeof workspaceId !== 'string' || typeof worktreeId !== 'string')
    return result;
  try {
    await write({
      workspaceId,
      worktreeId,
      patch: { label: title },
      idempotencyKey,
    });
    return { ...result, name: title };
  } catch (error) {
    logMainProcessWarn("Couldn't set an agent-created worktree's title", error);
    return { ...result, titleNotSet: AGENT_WORKTREE_TITLE_NOT_SET };
  }
}
