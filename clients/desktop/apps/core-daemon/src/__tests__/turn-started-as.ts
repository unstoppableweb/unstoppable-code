import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/approvals/tool-checks';
import type { CanopyToolExecutorRuntime } from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { createDaemonChatTurnApprovalSession } from '../agent-claude-turn-approvals';
import { daemonTurnApprovalPolicy } from '../agent-turn-approval-policy';
import { addDaemonTurnInterfaceTools } from '../canopy-turn-interface-tools';
import {
  createDaemonTurnPersonReader,
  createDaemonTurnStartedByReader,
  createDaemonTurnStarterReader,
  type DaemonTurnStartedBy,
  type DaemonTurnStarter,
} from '../chat-turn-starter';

export interface TurnStartedAs {
  readonly startedBy: DaemonTurnStartedBy;
  readonly toldToApp: 'person' | 'other';
  readonly starter: DaemonTurnStarter;
  readonly outsideFile: 'asks the person' | 'refused';
}

export async function turnStartedAs(
  repository: ChatStateV2Repository,
  place: { readonly dataRoot: string; readonly worktree: string },
  scope: WorkerAgentTurnScope,
  messageId: string,
): Promise<TurnStartedAs> {
  const startedByPerson = createDaemonTurnPersonReader(() => repository);
  const chat = {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
  const { signal } = new AbortController();

  const told: TurnStartedAs['toldToApp'][] = [];
  const runtime = {} as CanopyToolExecutorRuntime;
  addDaemonTurnInterfaceTools(
    {
      startedByPerson,
      showFiles: ({ startedBy }) => {
        told.push(startedBy);
        return Promise.reject(new Error('No file is shown here.'));
      },
    },
    {
      ...chat,
      cwdRootId: 'root-a',
      active: () => true,
      turn: () => ({ cwd: place.worktree, messageId, signal }),
    },
    { served: new Set(), runtime },
  );
  await runtime
    .showFiles?.([{ path: 'notes.md', view: undefined, line: undefined }])
    .catch(() => undefined);
  const [toldToApp] = told;
  if (!toldToApp) throw new Error('The app was not asked to show a file.');

  let cards = 0;
  const session = createDaemonChatTurnApprovalSession({
    port: {
      readRules: () =>
        Promise.resolve({ project: [], global: [], unreadable: [] }),
      open: () => {
        cards += 1;
        return Promise.resolve({
          state: 'allowed',
          by: 'client',
          decision: { behavior: 'allow', scope: 'once' },
          secret: null,
        });
      },
      saveRule: () => Promise.reject(new Error('No rule is saved.')),
      startedByPerson,
    },
    turn: () => ({ turnRunId: `run-${messageId}`, signal, messageId }),
    ...chat,
    workspaceRoot: place.worktree,
    provider: 'claude',
    policy: daemonTurnApprovalPolicy({
      dataRoot: place.dataRoot,
      workspaceId: chat.projectId,
      cwd: place.worktree,
      mode: () => 'ask',
    }),
    sessionRules: [],
  });
  const { check, details, suggestedTarget } = approvalCheckForClaudeTool(
    'Read',
    { file_path: join(await realpath(tmpdir()), 'outside-the-worktree.md') },
    place.worktree,
  );
  const { decision } = await session.check(check, {
    title: 'Claude wants to use Read',
    details,
    suggestedTarget,
    toolUseId: `tool-${messageId}`,
  });
  if ((decision === 'allow') !== (cards === 1))
    throw new Error(`Unexpected answer: ${decision} after ${cards} cards`);

  return {
    startedBy: await createDaemonTurnStartedByReader(() => repository)(
      scope,
      messageId,
    ),
    toldToApp,
    starter: await createDaemonTurnStarterReader(() => repository, undefined, {
      botModesOn: () => false,
      storedMode: () => Promise.resolve('ask'),
    })(scope, messageId),
    outsideFile: decision === 'allow' ? 'asks the person' : 'refused',
  };
}
