import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import { readCoworkMigrationWorkspaceId } from '@canopy/core-runtime/node/workspace/cowork-migration-lookup';
import type { DaemonAgentTurnHarness } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import {
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { DaemonCopilotTurnOptions } from './agent-copilot-turns';
import type { DaemonProviderTurnContext } from './agent-provider-turn-harness';
import { unservedSessionTurnPart } from './agent-session-turn-parts';
import { readDaemonTurnProject } from './chat-turn-instructions';

export const DAEMON_COPILOT_TURN_REFUSED_MESSAGE =
  "Copilot can't run this kind of turn in the background.";

export const DAEMON_COPILOT_NOT_COMPOSED_MESSAGE =
  "Your Copilot sign-in isn't kept by this background service, so your message wasn't sent.";

export function copilotTurnRefusal(
  params: WorkerAgentTurnRunParams,
): string | null {
  const part = unservedSessionTurnPart(params, 'copilot');
  return part && `${DAEMON_COPILOT_TURN_REFUSED_MESSAGE} (${part})`;
}

export type DaemonCopilotTurnInputs = Pick<
  DaemonCopilotTurnOptions,
  | 'bots'
  | 'capabilities'
  | 'checkBotTool'
  | 'getRepository'
  | 'homeEnvironment'
  | 'log'
  | 'mcpServers'
  | 'readPreferences'
  | 'routes'
  | 'source'
  | 'storedMode'
  | 'toolKeys'
  | 'turnEnvironment'
> &
  Required<Pick<DaemonCopilotTurnOptions, 'checkProjectTool'>>;

export async function createDaemonCopilotTurns(
  context: DaemonProviderTurnContext,
): Promise<DaemonAgentTurnHarness> {
  const { dataRoot, os, copilot: inputs } = context;
  if (!inputs)
    return {
      refusal: () => DAEMON_COPILOT_NOT_COMPOSED_MESSAGE,
      run: () => Promise.resolve('failed'),
    };
  const { createDaemonCopilotTurnHarness } =
    await import('./agent-copilot-turns');
  return createDaemonCopilotTurnHarness({
    ...inputs,
    dataDir: dataRoot,
    os,
    environment: context.environment,
    agentCustody: context.agentCustody ?? 'desktop',
    approvals: context.approvals,
    turnStarter: context.turnStarter,
    ...(context.secrets && { secrets: context.secrets }),
    ...(context.continuations && { continuations: context.continuations }),
    ...(context.toolReloads && { toolReloads: context.toolReloads }),
    resolveCwd: context.resolveCwd,
    memoryPolicy: createDaemonLocalMemoryPolicy({ dataRoot }),
    isCowork: async (workspaceId) =>
      workspaceId === STANDALONE_CHAT_PROJECT_ID ||
      (await readDaemonTurnProject(dataRoot, workspaceId))?.type === 'cowork',
    standaloneHome: async (worktreeId) => {
      const projectId = await readCoworkMigrationWorkspaceId(
        dataRoot,
        worktreeId,
      );
      return (await readDaemonTurnProject(dataRoot, projectId))?.type ===
        'cowork'
        ? { projectId, worktreeId: COWORK_HOME_WORKTREE_ID }
        : undefined;
    },
  });
}
