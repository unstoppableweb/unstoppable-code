import type { AgentJson } from '@canopy/agent-actions';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * CAN-10391: the receipt's sentence when the worktree exists but its label
 * patch failed. It never repeats the title the agent sent.
 */
export const AGENT_WORKTREE_TITLE_NOT_SET =
  "The worktree was created, but its title couldn't be set, so it keeps its generated name.";

/** The keyed, announced worktree label write `applyAgentWorktreeTitle` uses. */
export type AgentWorktreeLabelWrite = (request: {
  workspaceId: string;
  worktreeId: string;
  patch: { label: string };
  idempotencyKey: string;
}) => Promise<unknown>;

/**
 * CAN-10391: the one place an agent's asked `title` becomes the worktree's
 * name. It runs after `worktree.create`, `worktree.create_from` or
 * `worktree.create_from_link` answered with a result naming the worktree,
 * whether or not the call succeeded as a whole (a link create can answer
 * `ok: false` for a worktree it did create). The label goes through the
 * worktree label update the sidebar's rename uses (`core.worktree.update`),
 * keyed so a replay never writes over a later rename. The answer adds
 * `name` when the label was set; a failed write never fails the create,
 * since retrying it would make a second worktree: it adds `titleNotSet`.
 * Without a title, or a result naming no worktree, the result is unchanged.
 */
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
