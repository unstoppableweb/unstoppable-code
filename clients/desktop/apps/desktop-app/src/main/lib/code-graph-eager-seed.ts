import { daemonCodeGraphRoute } from '../code-graph/daemon-code-graph-route-context';
import { isCodeGraphAvailableForWorkspace } from './code-graph-availability';
import { isE2eBuild } from './e2e-gate';

export type CodeGraphEagerSeedResult =
  | { status: 'seeded'; source: 'base-worktree' | 'workspace-shadow' }
  | { status: 'existing' | 'disabled' | 'no-compatible-source' }
  | { status: 'failed'; message: string };

export async function eagerSeedNewWorktreeCodeGraph(input: {
  workspaceId: string;
  worktreeId: string;
  baseWorktreeId?: string;
}): Promise<CodeGraphEagerSeedResult> {
  if (isE2eBuild() || !isCodeGraphAvailableForWorkspace(input.workspaceId)) {
    return { status: 'disabled' };
  }
  try {
    const answer = await (
      await daemonCodeGraphRoute()
    ).buildCodeGraphInDaemon({
      kind: 'worktree',
      workspaceId: input.workspaceId,
      worktreeId: input.worktreeId,
      mode: 'seed',
      ...(input.baseWorktreeId === undefined
        ? {}
        : { seedFrom: input.baseWorktreeId }),
    });
    if (answer.kind !== 'worktree_seed')
      return { status: 'failed', message: 'malformed seed answer' };
    if (answer.status === 'seeded' && answer.source !== undefined)
      return { status: 'seeded', source: answer.source };
    return {
      status:
        answer.status === 'existing' ? 'existing' : 'no-compatible-source',
    };
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
