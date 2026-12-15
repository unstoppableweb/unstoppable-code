import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { getOrCreateRoutedSession } from '@canopy/core-runtime/node/agent/session';
import {
  getProviderTurnUserMessageId,
  restrictSessionApprovalRules,
} from '@canopy/core-runtime/node/agent/session';
import { readNativeHistoryReplayPrompt } from '../agents/transcript-fork-context';
import {
  boundingApprovalMode,
  setLiveApprovalMode,
} from '../approvals/live-approval-modes';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { stopChatTurnExactly } from '../canopy-runtime/chat-turn-stop';
import { resolveChatTurnApprovalAuthority } from '../lib/chat-turn-approval-authority';
import { getMainWindow } from '../lib/main-window-focus';
import {
  PipelineEditorTurnSupersededError,
  assertPipelineEditorTurnCurrent,
  runningPipelineEditorTurn,
} from '../pipeline-editor/editor-turns';
import { createPipelineEditorToolRuntime } from '../pipeline-editor/runtime';
import { forgetNativeConversationId } from '../services/chat-state-service';
import type { TurnServingHost } from './served-turn';
import { chatTurnApprovalRevision } from './turn-approval-revision';
import { desktopTurnRouteLifecycle } from './turn-route-registry';
import { turnSessionAwaitsNewRoute } from './turn-worker-host';
import { workerRootPath } from './worker-root-path';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import {
  sampleRevisionThenRead,
  type TurnGatePort,
  type TurnServingRef,
} from './turn-serving-ports';

function chatOf(ref: TurnServingRef): {
  projectId: string;
  worktreeId: string;
  chatId: string;
} {
  return {
    projectId: ref.scope.workspaceId,
    worktreeId: ref.scope.worktreeId,
    chatId: ref.scope.chatId,
  };
}

/** The in-process pre-send gates (W14 R2), composed once. */
const desktopTurnGates: TurnGatePort = {
  approvalStillCurrent: (ref, read) => {
    const chat = chatOf(ref);
    if (chatTurnApprovalRevision(chat) !== read.revisionBeforeRead)
      return { kind: 'stale' };
    const bound = boundingApprovalMode(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
      read.chatApprovalMode,
    );
    return bound === read.chatApprovalMode
      ? { kind: 'pass' }
      : { kind: 'stale' };
  },
  sessionRouteCurrent: (ref) =>
    turnSessionAwaitsNewRoute(ref.scope) ? { kind: 'stale' } : { kind: 'pass' },
  pipelineEditorTurnCurrent: (ref) => {
    try {
      assertPipelineEditorTurnCurrent(chatOf(ref), ref.userMessageId);
      return { kind: 'pass' };
    } catch (error) {
      if (error instanceof PipelineEditorTurnSupersededError)
        return {
          kind: 'refuse',
          reason: 'a newer turn rebound this Pipeline Editor chat',
        };
      throw error;
    }
  },
};

/** The served run's worker execution: the same context a staged run's execute gives. */
function servedWorkerRun(ref: TurnServingRef): {
  execute<T>(fn: () => T | Promise<T>): Promise<T>;
} {
  return {
    execute: (fn) =>
      runInAgentWorker({ kind: 'turn', runId: ref.turnRunId }, fn),
  };
}

let host: TurnServingHost | undefined;

function createDesktopTurnServingHost(): TurnServingHost {
  return {
    rootPath: (ref, cwdRootId, surface) =>
      workerRootPath(ref.scope, cwdRootId, surface),
    admittedApprovalRules: (ref, admissionId) =>
      getActiveDesktopRuntimeIfAccepting()?.chatTurnApprovals.admitted.read(
        admissionId,
        { turnRunId: ref.turnRunId, scope: ref.scope },
      ) ?? null,
    gates: desktopTurnGates,
    routes: desktopTurnRouteLifecycle,
    interfacePort: () => windowAgentInterfacePort(getMainWindow),
    recoverNativeHistory: (ref, userMessageId, options) =>
      readNativeHistoryReplayPrompt(chatOf(ref), userMessageId, options),
    forgetNativeConversation: (ref) => forgetNativeConversationId(chatOf(ref)),
    pipelineEditorRuntime: (descriptor) => {
      const editorChat = {
        projectId: descriptor.projectId,
        worktreeId: descriptor.worktreeId,
        chatId: descriptor.chatId,
      };
      return createPipelineEditorToolRuntime(
        { getMainWindow },
        {
          projectId: descriptor.projectId,
          worktreeId: descriptor.worktreeId,
          chatId: descriptor.chatId,
          providerType: descriptor.providerType,
          ...(descriptor.pluginSelections
            ? { pluginSelections: descriptor.pluginSelections }
            : {}),
          deferredToolsAllowed: descriptor.deferredToolsAllowed,
          ...(descriptor.model ? { model: descriptor.model } : {}),
          getTurn: () =>
            runningPipelineEditorTurn(
              editorChat,
              getProviderTurnUserMessageId(
                editorChat.projectId,
                editorChat.worktreeId,
                editorChat.chatId,
              ),
            ),
        },
      );
    },
    readApproval: (ref, send) => {
      const chat = chatOf(ref);
      return sampleRevisionThenRead(
        () => chatTurnApprovalRevision(chat),
        () =>
          resolveChatTurnApprovalAuthority(
            { ...chat, userMessageId: ref.userMessageId, ...send },
            { checkAdmission: false },
          ),
      );
    },
    applyApproval: (ref, read) => {
      const chat = chatOf(ref);
      restrictSessionApprovalRules(
        chat.projectId,
        chat.worktreeId,
        chat.chatId,
        read.sessionApprovalRules,
      );
      setLiveApprovalMode(
        chat.projectId,
        chat.worktreeId,
        chat.chatId,
        read.chatApprovalMode,
      );
    },
    createSession: (ref, options, onEvent, interfacePort, lifecycle) =>
      servedWorkerRun(ref).execute(() =>
        getOrCreateRoutedSession(options, onEvent, interfacePort, lifecycle),
      ),
    stop: async (ref) => {
      await stopChatTurnExactly(chatOf(ref), ref.userMessageId);
    },
  };
}

/** The serving host's ports for turns served in process (CAN-6995 S1b-2c). */
export function desktopTurnServingHost(): TurnServingHost {
  host ??= createDesktopTurnServingHost();
  return host;
}
