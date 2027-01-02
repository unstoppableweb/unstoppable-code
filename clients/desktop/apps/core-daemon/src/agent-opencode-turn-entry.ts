import type { CanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import type { DaemonAgentTurnHarness } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type {
  CanopyCallerDescriptor,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { createDaemonOpenCodePlanProposals } from './agent-opencode-plan-proposals';
import type { DaemonOpenCodeConnectionOptions } from './agent-opencode-connection';
import type { DaemonOpenCodeTurnOptions } from './agent-opencode-turns';
import { unservedSessionTurnPart } from './agent-session-turn-parts';
import type { DaemonProviderTurnContext } from './agent-provider-turn-harness';
import { readCoworkMigrationWorkspaceId } from '@canopy/core-runtime/node/workspace/cowork-migration-lookup';
import {
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  hostAttachmentFiles,
  messageHostAttachments,
} from './chat-host-attachments';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { createDaemonTurnPersonReader } from './chat-turn-starter';
import { readDaemonTurnProject } from './chat-turn-instructions';

export const DAEMON_OPENCODE_TURN_REFUSED_MESSAGE =
  "OpenCode can't run this kind of turn in the background.";

export function openCodeTurnRefusal(
  params: WorkerAgentTurnRunParams,
): string | null {
  const part = unservedSessionTurnPart(params, 'opencode');
  return part && `${DAEMON_OPENCODE_TURN_REFUSED_MESSAGE} (${part})`;
}

export const DAEMON_OPENCODE_NOT_COMPOSED_MESSAGE =
  "OpenCode isn't available in this background service, so your message wasn't sent.";

export interface DaemonOpenCodeTurnInputs extends Pick<
  DaemonOpenCodeTurnOptions,
  | 'bots'
  | 'capabilities'
  | 'checkBotTool'
  | 'homeEnvironment'
  | 'log'
  | 'mcpServers'
  | 'readPreferences'
  | 'routes'
  | 'storedMode'
  | 'toolKeys'
  | 'validateSchema'
> {
  readonly connection: Omit<DaemonOpenCodeConnectionOptions, 'dataRoot' | 'os'>;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly fileRoots: DaemonChatFileRoots;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'>;
  readonly caller: CanopyCallerDescriptor;
  readonly planInstruction: Parameters<
    typeof createDaemonOpenCodePlanProposals
  >[0]['instruction'];
  readonly onError: (error: unknown, context: string) => void;
}

function attachmentsReader({
  getRepository,
  fileRoots,
}: DaemonOpenCodeTurnInputs): NonNullable<
  DaemonOpenCodeTurnOptions['attachments']
> {
  return async ({ workspaceId: projectId, worktreeId, chatId }, messageId) => {
    const scope = { projectId, worktreeId };
    const state = await getRepository()?.getState(scope, {
      chatIds: [chatId],
      messageAnchor: { messageId },
    });
    const message = state?.tabsFile.tabs
      .find(({ id }) => id === chatId)
      ?.messages.find(({ id }) => id === messageId);
    const files = message && messageHostAttachments(message);
    return files && hostAttachmentFiles(fileRoots, scope, files);
  };
}

export async function createDaemonOpenCodeTurns(
  context: DaemonProviderTurnContext,
): Promise<DaemonAgentTurnHarness> {
  const { dataRoot, os, opencode: inputs } = context;
  if (!inputs)
    return {
      refusal: () => DAEMON_OPENCODE_NOT_COMPOSED_MESSAGE,
      run: () => Promise.resolve('failed'),
    };
  const [
    { createDaemonOpenCodeTurnHarness },
    { createDaemonOpenCodeConnection },
  ] = await Promise.all([
    import('./agent-opencode-turns'),
    import('./agent-opencode-connection'),
  ]);
  return createDaemonOpenCodeTurnHarness({
    ...inputs,
    dataDir: dataRoot,
    agentCustody: context.agentCustody ?? 'desktop',
    approvals: context.approvals,
    turnStarter: context.turnStarter,
    ...(context.checkProjectTool && {
      checkProjectTool: context.checkProjectTool,
    }),
    startedByPerson: createDaemonTurnPersonReader(inputs.getRepository),
    ...(context.secrets && { secrets: context.secrets }),
    ...(context.continuations && { continuations: context.continuations }),
    ...(context.toolReloads && { toolReloads: context.toolReloads }),
    resolveCwd: context.resolveCwd,
    connection: createDaemonOpenCodeConnection({
      ...inputs.connection,
      dataRoot,
      os,
    }),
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
    attachments: attachmentsReader(inputs),
    proposePlan: createDaemonOpenCodePlanProposals({
      getRepository: inputs.getRepository,
      dispatcher: inputs.dispatcher,
      caller: inputs.caller,
      instruction: inputs.planInstruction,
      onError: inputs.onError,
    }),
  });
}
