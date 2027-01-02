import type { BrowserWindow } from 'electron';
import type {
  TaskCreator,
  WorktreeGitFailedEvent,
  WorktreeGitReadyEvent,
  WorktreeNeedsRepairEvent,
} from '@canopy/desktop-shared/types';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import { needsRepairEventFor } from '../app-advisor/presentation-held-back';
import { recordWorktreeCrudTelemetry } from './desktop-telemetry';
import { startProjectWorktreePostCreateSetup } from './project-worktree-runtime';
import { createWorktreeFromSelection } from './worktree-creation';
import { resolveWorktreeCreationSelection } from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import { getWorkspaceType } from './workspace-registry';
import { startWorkspaceWorktreePostCreateSetup } from './workspace-worktree-runtime';

export type AgentChatWorktreeResult =
  | { status: 'created'; worktreeId: string }
  | { status: 'unavailable'; message: string }
  | { status: 'needs-repair'; message: string };

export async function createAgentChatWorktree(input: {
  workspaceId: string;
  baseWorktreeId?: string;
  baseBranch?: string;
  idempotencyKey: string;
  callerSource?: 'agent-chat' | 'app-advisor';
  createdBy?: TaskCreator;
  botHoldable?: true;
  background?: true;
  interfacePort: AgentInterfacePort;
  getWindow: () => BrowserWindow | null;
}): Promise<AgentChatWorktreeResult> {
  const { workspaceId, baseWorktreeId, baseBranch, interfacePort } = input;
  const kind = getWorkspaceType(workspaceId);
  if (kind !== 'single-repo' && kind !== 'multi-repo')
    return { status: 'unavailable', message: 'Failed to create worktree.' };
  let replayed = false;
  const lifecycle = {
    workspaceId,
    ...resolveWorktreeCreationSelection(
      {
        ...(baseWorktreeId ? { baseWorktreeId } : {}),
        ...(baseBranch ? { baseBranch } : {}),
      },
      kind,
    ),
    idempotencyKey: input.idempotencyKey,
    callerSource: input.callerSource ?? 'agent-chat',
    ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    ...(input.createdBy && input.botHoldable
      ? { botHoldable: true as const }
      : {}),
    onKeyedReplay: (): void => {
      replayed = true;
    },
    startPostCreateSetup: true,
    getWindow: input.getWindow,
    deferGitSetup: true,
    onGitReady: (payload: WorktreeGitReadyEvent): void => {
      interfacePort.publishCreatedWorktreeGitReady(payload);
    },
    onGitFailed: (payload: WorktreeGitFailedEvent): void => {
      interfacePort.publishCreatedWorktreeGitFailed(payload);
    },
    onNeedsRepair: (payload: WorktreeNeedsRepairEvent): void => {
      interfacePort.publishCreatedWorktreeNeedsRepair(
        needsRepairEventFor(payload, input.background === true),
      );
    },
  };
  const outcome =
    kind === 'multi-repo'
      ? await createWorktreeFromSelection({
          ...lifecycle,
          workspaceKind: 'multi-repo',
          startWorkspacePostCreateSetup: startWorkspaceWorktreePostCreateSetup,
        })
      : await createWorktreeFromSelection({
          ...lifecycle,
          workspaceKind: 'single-repo',
          startProjectPostCreateSetup: startProjectWorktreePostCreateSetup,
        });
  interfacePort.publishCreatedWorktree(workspaceId);
  if (outcome.status === 'needs-repair')
    return {
      status: 'needs-repair',
      message: `Worktree creation needs repair before it can continue: ${outcome.repairIssues.map((issue) => issue.message).join('; ')}`,
    };
  if (!replayed)
    recordWorktreeCrudTelemetry({
      action: 'create',
      workspaceId,
      source: kind === 'multi-repo' ? 'multi_repo' : 'single_repo',
    });
  return { status: 'created', worktreeId: outcome.record.worktreeId };
}
