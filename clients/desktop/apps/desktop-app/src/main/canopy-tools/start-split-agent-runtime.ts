import { randomUUID } from 'node:crypto';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  type ClaudeForkToolResult,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { drainCurrentSessionEvents } from '@canopy/desktop-shared/node/agent/session/session-event-router';
import { resolvePersistedChatExecutionHarness } from '@canopy/desktop-shared/types';
import {
  sanitizeSystemInstructionText,
  withWorktreeRelocationInstruction,
} from '@canopy/desktop-shared/lib/pending-system-instructions';
import { withChatAddressChangedInstruction } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { agentChatAddress } from '../lib/agent-chat-address';
import { sendWorktreeChatMessage } from '../services/chat-service';
import { clonePersistedWorktreeTab } from '../lib/worktree-open-tabs-fork';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import { getCurrentBranch } from '../lib/git';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import {
  createSingleRepoWorktree,
  createMultiRepoWorktree,
  type CreateWorktreeServiceOptions,
} from '../lib/worktree-service';
import { startProjectWorktreePostCreateSetup } from '../lib/project-worktree-runtime';
import { startWorkspaceWorktreePostCreateSetup } from '../lib/workspace-worktree-runtime';
import { forkCodexThreadForNewChat } from '../canopy-runtime/daemon-codex-thread-fork-route';
import {
  forkOpenCodeSessionByIdViaOneShot,
  discardUnpublishedOpenCodeFork,
} from '../opencode/fork-session';
import {
  getSessionInterfaceToolRegistry,
  interfaceToolAudience,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { presentAppAdvisorAction } from '../app-advisor/presentation-tools';
import {
  AGENT_CHAT_INTERFACE_TEXTS,
  agentChatInterfacePresent,
} from './agent-chat-interface';
import type { AppAdvisorToolRuntimeSurfaces } from '../app-advisor/runtime';
import type { WorktreeActionRuntime } from './worktree-actions';
import { isClaudeChainUuid } from '@canopy/desktop-shared/lib/claude-fork-resume-point';
import { closeRejectedSplitAgentStartup } from '../services/split-agent-startup';
import { readBotModeOriginsStamp } from '../bots/bot-mode-origins';
import {
  admitHostedSplit,
  checkedStarter,
  HOSTED_SPLIT_SEND_OPTIONS,
  hostedSplitCleanup,
  hostedSplitCommand,
  hostedSplitFirstSend,
  publishHostedSplit,
  readHostedSplitSource,
  SPLIT_TASK_INSTRUCTION_ID,
  splitStarterForDaemon,
} from './hosted-split-agent';
import { sendSplitThroughDaemon } from './split-agent-daemon-send';

const FORK_TOOL_RESULT =
  'This is the independent forked chat. The source chat continues separately.';
const FORK_SIBLING_TOOL_RESULT =
  'Not run in this fork; the call belongs to the source chat.';

function claudeSplitForkAnchor(
  messages: readonly PersistedChatMessage[],
): { resumeAt: string; toolResults: ClaudeForkToolResult[] } | undefined {
  const open: string[] = [];
  let anchor: PersistedChatMessage | undefined;
  for (const message of messages) {
    if (message.parentToolUseId) continue;
    if (isClaudeChainUuid(message.claudeUuid)) anchor = message;
    for (const block of message.blocks) {
      if (block.type === 'tool_use') open.push(block.toolUseId);
      else if (block.type === 'tool_result') {
        const index = open.indexOf(block.toolUseId);
        if (index >= 0) open.splice(index, 1);
      }
    }
  }
  const splitToolUseId = open[open.length - 1];
  if (
    !splitToolUseId ||
    anchor?.role !== 'assistant' ||
    !isClaudeChainUuid(anchor.claudeUuid) ||
    !anchor.blocks.some(
      (block) =>
        block.type === 'tool_use' && block.toolUseId === splitToolUseId,
    )
  ) {
    return undefined;
  }
  return {
    resumeAt: anchor.claudeUuid,
    toolResults: open.map((toolUseId) => ({
      toolUseId,
      content:
        toolUseId === splitToolUseId
          ? FORK_TOOL_RESULT
          : FORK_SIBLING_TOOL_RESULT,
    })),
  };
}

export async function startSplitAgent(
  kind: 'start_forked_agent' | 'start_branched_agent',
  input: { followUpInstruction: string },
  runtime: WorktreeActionRuntime & {
    appAdvisorSurfaces?: AppAdvisorToolRuntimeSurfaces;
  },
  caller: { readonly chatTurn: boolean },
): Promise<{
  ok: true;
  chatId: string;
  worktreeId: string;
  delivery: 'submitted';
  independent: true;
  contextTransfer?: 'transcript';
}> {
  const {
    projectId,
    worktreeId: sourceWorktreeId,
    chatId: sourceChatId,
  } = runtime;
  runtime.signal?.throwIfAborted();
  const sourceChat = {
    projectId,
    worktreeId: sourceWorktreeId,
    chatId: sourceChatId,
  };
  await admitHostedSplit(sourceChat, caller);
  if (
    kind === 'start_branched_agent' &&
    runtime.executionScope === 'directory'
  ) {
    throw new Error('Starting a branched agent requires a worktree chat.');
  }
  if (kind === 'start_branched_agent' && isBotProjectId(projectId)) {
    throw new Error('Starting a branched agent requires a Code worktree chat.');
  }
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    sourceWorktreeId === APP_ADVISOR_WORKTREE_ID
  ) {
    throw new Error(
      'The legacy Orchestrator global slot cannot start a forked agent; select a Work Entry chat.',
    );
  }
  if (isBotProjectId(projectId) && !runtime.appAdvisorSurfaces) {
    throw new Error(
      'Starting an Orchestrator fork requires Orchestrator surfaces.',
    );
  }
  const sourceTarget = resolveWorktreeTargetIds(projectId, sourceWorktreeId);
  if (!sourceTarget) {
    throw new Error(
      'Starting forked or branched agents requires a worktree chat.',
    );
  }
  const config =
    kind === 'start_branched_agent'
      ? await readWorkspaceConfig(sourceTarget.projectId)
      : undefined;
  if (kind === 'start_branched_agent' && config?.type === 'cowork') {
    throw new Error('Starting a branched agent requires a worktree chat.');
  }
  if (
    kind === 'start_branched_agent' &&
    !agentChatInterfacePresent({
      projectId,
      worktreeId: sourceWorktreeId,
      chatId: sourceChatId,
      action: {
        type: 'worktree-chat.send_message',
        projectId,
        worktreeId: sourceWorktreeId,
        chatId: sourceChatId,
        text: 'Continue',
      },
    })
  )
    throw new Error(AGENT_CHAT_INTERFACE_TEXTS.needsWindow);
  await drainCurrentSessionEvents({
    projectId,
    worktreeId: sourceWorktreeId,
    chatId: sourceChatId,
  });
  const {
    tab: source,
    options: sourceOptions,
    route,
  } = await readHostedSplitSource(sourceChat, caller);
  runtime.signal?.throwIfAborted();
  if (source.kind === 'file' || source.readOnly || !source.messages.length) {
    throw new Error(
      'The source must be an existing editable chat with conversation history.',
    );
  }
  const sourceRoot = resolveWorktreeCwd(
    projectId,
    sourceWorktreeId,
    source.selectedRepoId,
  );
  const chatId = `chat-${randomUUID()}`;
  const cloned = clonePersistedWorktreeTab(
    source,
    {
      projectId,
      sourceWorktreeId,
      destinationWorktreeId: sourceWorktreeId,
    },
    sourceRoot,
    sourceRoot,
    chatId,
    new Date().toISOString(),
  );
  if (!cloned) throw new Error('The source chat cannot be forked.');
  cloned.messages = [];
  cloned.interfaceMode = 'canopy';
  const harness = resolvePersistedChatExecutionHarness(source);
  const isOpenCode =
    harness === 'opencode' || source.providerType === 'opencode';
  if (isOpenCode && !source.sdkSessionId)
    throw new Error(
      'OpenCode needs a saved native session before it can start an independent fork.',
    );
  const transcriptFork =
    harness === 'cursor' || source.providerType === 'cursor';
  if (transcriptFork) {
    throw new Error(
      kind === 'start_branched_agent'
        ? 'Branched agents are not available for Cursor chats.'
        : 'Forked agents are not available for Cursor chats.',
    );
  }
  let unpublishedOpenCodeFork:
    | Parameters<typeof discardUnpublishedOpenCodeFork>[0]
    | undefined;
  let canonicalPublicationStarted = false;
  const forkProviderContext = async (
    destinationProjectId: string,
    destinationWorktreeId: string,
    destinationRoot: string,
  ): Promise<void> => {
    if (isOpenCode && source.sdkSessionId) {
      const forked = await forkOpenCodeSessionByIdViaOneShot({
        model: source.model,
        cwd: destinationRoot,
        projectId: destinationProjectId,
        worktreeId: destinationWorktreeId,
        chatId,
        sourceProjectId: projectId,
        sourceWorktreeId,
        sourceChatId,
        sourceCwd: sourceRoot,
        sourceSessionId: source.sdkSessionId,
        signal: runtime.signal,
      });
      cloned.sdkSessionId = forked.sessionId;
      if (forked.executionContext !== undefined)
        cloned.executionContext = forked.executionContext;
      if (cloned.forkedFrom) delete cloned.forkedFrom.modelContext;
      unpublishedOpenCodeFork = {
        projectId: destinationProjectId,
        worktreeId: destinationWorktreeId,
        chatId,
        cwd: destinationRoot,
        sessionId: cloned.sdkSessionId,
      };
      runtime.signal?.throwIfAborted();
      return;
    }
    if (harness !== 'codex' || !source.sdkSessionId) return;
    cloned.sdkSessionId = await forkCodexThreadForNewChat({
      projectId: destinationProjectId,
      worktreeId: destinationWorktreeId,
      chatId,
      ...(source.selectedRepoId
        ? { selectedRepoId: source.selectedRepoId }
        : {}),
      sourceThreadId: source.sdkSessionId,
      ...(source.modelConfig ? { modelConfig: source.modelConfig } : {}),
    });
  };
  try {
    runtime.signal?.throwIfAborted();
    if (kind === 'start_forked_agent') {
      await forkProviderContext(projectId, sourceWorktreeId, sourceRoot);
    }
    runtime.signal?.throwIfAborted();
    let destinationProjectId = projectId;
    let worktreeId = sourceWorktreeId;
    const handoff = ['You are now running as an independent forked chat.'];
    if (kind === 'start_branched_agent') {
      destinationProjectId = sourceTarget.projectId;
      const sourceBranch =
        config?.type === 'single-repo' || source.selectedRepoId
          ? await getCurrentBranch(sourceRoot)
          : undefined;
      let completeBranchedProviderFork = (): void => {};
      let branchedProviderForkCompleted = false;
      let branchedProviderForkError: Error | undefined;
      const branchedProviderFork =
        (harness === 'codex' || isOpenCode) && source.sdkSessionId
          ? new Promise<void>((resolve) => {
              completeBranchedProviderFork = resolve;
            })
          : undefined;
      const options: CreateWorktreeServiceOptions = {
        workspaceId: sourceTarget.projectId,
        baseWorktreeId: sourceTarget.worktreeId,
        deferGitSetup: true,
        startPostCreateSetup: true,
        startProjectPostCreateSetup: startProjectWorktreePostCreateSetup,
        startWorkspacePostCreateSetup: startWorkspaceWorktreePostCreateSetup,
        getWindow: runtime.getWindow,
        beforeGitReady: async (event): Promise<void> => {
          if (!branchedProviderFork) return;
          try {
            await forkProviderContext(
              destinationProjectId,
              event.worktreeId,
              resolveWorktreeCwd(
                destinationProjectId,
                event.worktreeId,
                source.selectedRepoId,
              ),
            );
            branchedProviderForkCompleted = true;
          } catch (error) {
            const normalizedError =
              error instanceof Error ? error : new Error(String(error));
            branchedProviderForkError = normalizedError;
            throw normalizedError;
          }
        },
        onGitSetupSettled: (event): void => {
          if (!branchedProviderFork) return;
          if (event.outcome !== 'ready' || !branchedProviderForkCompleted) {
            branchedProviderForkError ??= new Error(
              `Worktree setup ended before the ${isOpenCode ? 'OpenCode' : 'Codex'} context could be forked.`,
            );
          }
          completeBranchedProviderFork();
        },
        onGitReady: (event) =>
          runtime.interfacePort.publishWorktreeGitReady(event),
        onGitFailed: (event) => {
          if (branchedProviderFork) {
            branchedProviderForkError ??= new Error(event.error);
          }
          runtime.interfacePort.publishWorktreeGitFailed(event);
        },
        onNeedsRepair: (event) => {
          if (branchedProviderFork) {
            branchedProviderForkError ??= new Error(
              'The new worktree requires repair before starting a branched agent.',
            );
            completeBranchedProviderFork();
          }
          runtime.interfacePort.publishWorktreeNeedsRepair(event);
        },
      };
      const created =
        config?.type === 'single-repo'
          ? await createSingleRepoWorktree(options)
          : await createMultiRepoWorktree(options);
      if ('needsRepair' in created && created.needsRepair) {
        throw new Error(
          'The new worktree requires repair before starting a branched agent.',
        );
      }
      worktreeId = created.id;
      await branchedProviderFork;
      if (branchedProviderForkError !== undefined) {
        throw branchedProviderForkError;
      }
      const destinationRoot = resolveWorktreeCwd(
        destinationProjectId,
        worktreeId,
        source.selectedRepoId,
      );
      cloned.pendingSystemInstructions = withWorktreeRelocationInstruction(
        cloned.pendingSystemInstructions,
        sourceRoot,
        destinationRoot,
        { sourceBranch },
      );
      runtime.interfacePort.publishWorkspaceWorktrees(
        destinationProjectId,
        await readWorkspaceWorktrees(destinationProjectId),
      );
    } else {
      const label = source.description?.trim() || source.title.trim() || 'Chat';
      cloned.title = label.startsWith('Fork: ') ? label : `Fork: ${label}`;
      delete cloned.description;
    }
    cloned.pendingSystemInstructions = [
      ...(cloned.pendingSystemInstructions ?? []).filter(
        (instruction) => instruction.id !== SPLIT_TASK_INSTRUCTION_ID,
      ),
      {
        id: SPLIT_TASK_INSTRUCTION_ID,
        text: sanitizeSystemInstructionText(
          [
            ...handoff,
            'Follow-up instruction from the originating tool call:',
            input.followUpInstruction,
          ].join('\n'),
        ),
      },
    ];
    cloned.pendingSystemInstructions = withChatAddressChangedInstruction(
      cloned.pendingSystemInstructions,
      agentChatAddress(destinationProjectId, worktreeId, cloned.id),
      agentChatAddress(projectId, sourceWorktreeId, sourceChatId),
    );
    const splitAnchor =
      kind === 'start_forked_agent' &&
      harness === 'claude' &&
      source.sdkSessionId
        ? claudeSplitForkAnchor(source.messages)
        : undefined;
    const destinationScope = { projectId: destinationProjectId, worktreeId };
    let turnAccepted = false;
    runtime.signal?.throwIfAborted();
    canonicalPublicationStarted = true;
    try {
      runtime.signal?.throwIfAborted();
      await publishHostedSplit(
        sourceChat,
        destinationScope,
        cloned,
        sourceOptions.interfaceMode,
        { options: sourceOptions, route },
      );
      runtime.signal?.throwIfAborted();
      if (kind === 'start_branched_agent')
        await presentAppAdvisorAction({
          action: {
            type: 'worktree-chat.open_tab',
            projectId: destinationProjectId,
            worktreeId,
            chatId,
          },
          destination: {
            projectId: projectId,
            worktreeId: sourceWorktreeId,
            chatId: sourceChatId,
          },
          boundTools:
            getSessionInterfaceToolRegistry()?.availableFor(
              interfaceToolAudience(sourceChatId),
            ) ?? [],
        }).catch(() => undefined);
      const botModeOrigins = await readBotModeOriginsStamp({
        projectId,
        worktreeId: sourceWorktreeId,
        chatId: sourceChatId,
        chatTurn: caller.chatTurn,
      });
      runtime.signal?.throwIfAborted();
      if (route === 'daemon')
        await sendSplitThroughDaemon(
          {
            ...hostedSplitFirstSend(sourceOptions, cloned),
            ...destinationScope,
            chatId,
            text: 'Continue',
            botModeOrigins:
              botModeOrigins ?? (await splitStarterForDaemon(sourceChat)),
          },
          {
            signal: runtime.signal,
            onTurnAccepted: () => {
              turnAccepted = true;
            },
          },
          hostedSplitCommand,
        );
      else {
        const unrecorded =
          caller.chatTurn &&
          botModeOrigins === undefined &&
          (await checkedStarter(sourceChat)) === undefined;
        runtime.signal?.throwIfAborted();
        await sendWorktreeChatMessage(
          {
            ...hostedSplitFirstSend(sourceOptions, cloned),
            ...(splitAnchor && source.sdkSessionId
              ? {
                  sdkSessionId: source.sdkSessionId,
                  claudeForkSession: true,
                  claudeForkResumeAt: splitAnchor.resumeAt,
                  claudeForkToolResults: splitAnchor.toolResults,
                  claudeForkStartsFresh: undefined,
                }
              : {}),
            projectId: destinationProjectId,
            worktreeId,
            chatId,
            text: 'Continue',
            turnSource: 'agent',
            ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
            ...(unrecorded && { botModeOriginsUnrecorded: true as const }),
          },
          {
            ...HOSTED_SPLIT_SEND_OPTIONS,
            getWindow: runtime.getWindow,
            admissionSignal: runtime.signal,
            onTurnAccepted: () => {
              turnAccepted = true;
            },
            ...(runtime.appAdvisorSurfaces
              ? { appAdvisorSurfaces: runtime.appAdvisorSurfaces }
              : {}),
          },
        );
      }
      return {
        ok: true,
        chatId,
        worktreeId,
        delivery: 'submitted',
        independent: true,
        ...(transcriptFork ? { contextTransfer: 'transcript' as const } : {}),
      };
    } catch (error) {
      if (turnAccepted) throw error;
      return await closeRejectedSplitAgentStartup(
        { ...destinationScope, chatId },
        error,
        hostedSplitCleanup,
      );
    }
  } catch (error) {
    if (!canonicalPublicationStarted && unpublishedOpenCodeFork) {
      await discardUnpublishedOpenCodeFork(unpublishedOpenCodeFork);
    }
    throw error;
  }
}
