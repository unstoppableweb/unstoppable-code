import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import {
  buildSessionKey,
  destroySession,
  getSession,
  getSessionProviderType,
  getSessionSelectedModel,
  sessionHasActiveTurnOrNativeWork,
  updateSessionModel,
  updateSessionTurnSettingsModel,
} from '@canopy/core-runtime/node/agent/session';
import {
  isNativeOpenCodeSelection,
  resolveChatModelChangeKeptHarness,
  supportsChatHarnessChoice,
} from '@canopy/desktop-shared/lib/chat-model-selection';
import {
  getExecutionHarnessForModel,
  IPC_CHANNELS,
  isAgentModel,
  STANDALONE_CHAT_PROJECT_ID,
  type AgentProviderType,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessError } from '../lib/main-process-logging';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { sendToWindow } from '../lib/window-send';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';
import { getChatQueueService } from '../services/chat-queue-service';

/*
 * CAN-9908: Electron main's answers to core-daemon's `chat.set_model` hooks
 * (`owner.chat.modelChange.{prepare,apply}`, scope `core:chat-model-change`).
 *
 * - `prepare`: checks any registered live pairing/publication guard
 *   (`publishGuardId`), checks whether the chat has an active turn or native
 *   work, and resolves main's model-harness assignment rules before
 *   core-daemon commits.
 * - `apply`: runs main's post-commit effects (queued hook-chat model update,
 *   live provider session update or recycle, restart hold refresh, and
 *   standalone metadata push) exactly once after an `applied` commit.
 */

export interface ChatModelChangePublishGuardEntry {
  readonly canCommit?: () => boolean;
  readonly getWindow?: () => BrowserWindow | null;
}

const publishGuards = new Map<string, ChatModelChangePublishGuardEntry>();

/** Registers a live guard/window handle for one in-flight `chat.set_model` commit. */
export function registerChatModelChangePublishGuard(
  entry: ChatModelChangePublishGuardEntry,
): { readonly id: string; dispose(): void } {
  const id = `mc-guard-${randomUUID()}`;
  publishGuards.set(id, entry);
  return {
    id,
    dispose: (): void => {
      publishGuards.delete(id);
    },
  };
}

export interface ChatModelChangeOwnerPrepareInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly model: string | null;
  readonly providerType: AgentProviderType;
  readonly executionHarness?: string;
  readonly currentModel?: string;
  readonly currentProvider?: string;
  readonly currentHarness?: string;
  readonly currentHarnessExplicitlyChosen?: boolean;
  readonly legacyCodexEffort?: boolean;
  readonly publishGuardId?: string;
}

export interface ChatModelChangeOwnerPrepareOutput {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly hasActiveTurn: boolean;
  readonly currentHarness?: string;
  readonly targetHarness?: string;
  readonly savedTargetHarness?: string;
  readonly supportsHarnessChoice: boolean;
  readonly isNativeOpenCodeCurrent: boolean;
  readonly isNativeOpenCodeNext: boolean;
}

export interface ChatModelChangeOwnerApplyInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly model: string | null;
  readonly providerType: AgentProviderType;
  readonly publishGuardId?: string;
}

export interface ChatModelChangeOwnerHost {
  prepare(
    input: ChatModelChangeOwnerPrepareInput,
  ): Promise<ChatModelChangeOwnerPrepareOutput>;
  apply(input: ChatModelChangeOwnerApplyInput): Promise<boolean>;
}

function toModelHarness(value: string | undefined): ModelHarness | undefined {
  switch (value) {
    case 'claude':
    case 'codex':
    case 'cursor':
    case 'copilot':
    case 'opencode':
    case 'antigravity':
      return value;
    default:
      return undefined;
  }
}

function toProviderType(
  value: string | undefined,
): AgentProviderType | undefined {
  switch (value) {
    case 'claude':
    case 'codex':
    case 'ollama':
    case 'cursor':
    case 'opencode':
    case 'copilot':
    case 'antigravity':
      return value;
    default:
      return undefined;
  }
}

function resolveStandaloneChatProjectId(
  projectId: string,
  worktreeId: string,
): string | undefined {
  if (projectId === STANDALONE_CHAT_PROJECT_ID) return worktreeId;
  if (isCoworkWorkspace(projectId)) return projectId;
  return undefined;
}

export function createElectronChatModelChangeOwnerHost(
  options: { readonly getWindow?: () => BrowserWindow | null } = {},
): ChatModelChangeOwnerHost {
  return {
    prepare: (input) => {
      if (input.publishGuardId !== undefined) {
        const guard = publishGuards.get(input.publishGuardId);
        if (!guard || (guard.canCommit && !guard.canCommit())) {
          return Promise.resolve({
            allowed: false,
            reason: 'The chat change was not saved.',
            hasActiveTurn: false,
            supportsHarnessChoice: false,
            isNativeOpenCodeCurrent: false,
            isNativeOpenCodeNext: false,
          });
        }
      }
      const hasActiveTurn = sessionHasActiveTurnOrNativeWork(
        input.projectId,
        input.worktreeId,
        input.chatId,
      );
      const currentProvider =
        toProviderType(input.currentProvider) ?? input.providerType;
      const currentHarness =
        toModelHarness(input.currentHarness) ??
        (currentProvider === 'opencode' ? 'opencode' : undefined) ??
        (input.currentModel
          ? getExecutionHarnessForModel(input.currentModel)
          : undefined);
      if (input.model === null) {
        return Promise.resolve({
          allowed: true,
          hasActiveTurn,
          ...(currentHarness !== undefined ? { currentHarness } : {}),
          supportsHarnessChoice: true,
          isNativeOpenCodeCurrent: isNativeOpenCodeSelection(
            input.currentModel,
          ),
          isNativeOpenCodeNext: false,
        });
      }
      const requestedHarness = toModelHarness(input.executionHarness);
      const keptHarness = resolveChatModelChangeKeptHarness(
        {
          model: input.currentModel,
          providerType: currentProvider,
          executionHarness: toModelHarness(input.currentHarness),
          executionHarnessExplicitlyChosen:
            input.currentHarnessExplicitlyChosen === true,
        },
        input.model,
        requestedHarness,
      );
      const targetHarness =
        keptHarness ?? getExecutionHarnessForModel(input.model);
      let savedTargetHarness: ModelHarness | undefined;
      try {
        savedTargetHarness =
          keptHarness ??
          resolveFreshPinHarness(input.model, { intent: 'model-change' });
      } catch {
        return Promise.resolve({
          allowed: false,
          reason: 'The chat change was not saved.',
          hasActiveTurn,
          ...(currentHarness !== undefined ? { currentHarness } : {}),
          ...(targetHarness !== undefined ? { targetHarness } : {}),
          supportsHarnessChoice: false,
          isNativeOpenCodeCurrent: isNativeOpenCodeSelection(
            input.currentModel,
          ),
          isNativeOpenCodeNext: isNativeOpenCodeSelection(input.model),
        });
      }
      return Promise.resolve({
        allowed: true,
        hasActiveTurn,
        ...(currentHarness !== undefined ? { currentHarness } : {}),
        ...(targetHarness !== undefined ? { targetHarness } : {}),
        ...(savedTargetHarness !== undefined ? { savedTargetHarness } : {}),
        supportsHarnessChoice: targetHarness
          ? supportsChatHarnessChoice(input.model, targetHarness)
          : false,
        isNativeOpenCodeCurrent: isNativeOpenCodeSelection(input.currentModel),
        isNativeOpenCodeNext: isNativeOpenCodeSelection(input.model),
      });
    },
    apply: async (input) => {
      const { projectId, worktreeId, chatId, model, providerType } = input;
      if (model !== null) {
        // Loaded on first apply: a static import of lib/hook-chat puts this
        // file (reached from desktop-runtime) into an init cycle through
        // canopy-tools that leaves PIPELINE_AGENT_ACTION_TOOL_KEYS uninitialized.
        const { updateQueuedHookChatModel } = await import('../lib/hook-chat');
        await updateQueuedHookChatModel({
          projectId,
          worktreeId,
          chatId,
          model,
        });
        const session = getSession(projectId, worktreeId, chatId);
        if (
          session &&
          !sessionHasActiveTurnOrNativeWork(projectId, worktreeId, chatId)
        ) {
          const currentSelectedModel = getSessionSelectedModel(
            projectId,
            worktreeId,
            chatId,
          );
          const activeProvider = getSessionProviderType(
            projectId,
            worktreeId,
            chatId,
          );
          if (
            isAgentModel(model) ||
            isAgentModel(currentSelectedModel) ||
            (activeProvider !== undefined && activeProvider !== providerType)
          ) {
            await destroySession(projectId, worktreeId, chatId, {
              retainDelegations: true,
            });
          } else {
            await session.setModel(model);
            updateSessionModel(
              buildSessionKey(projectId, worktreeId, chatId),
              model,
            );
            updateSessionTurnSettingsModel(
              projectId,
              worktreeId,
              chatId,
              model,
            );
          }
        }
      }
      getChatQueueService().refreshRestartHold({
        projectId,
        worktreeId,
        chatId,
      });
      const standaloneChatProjectId = resolveStandaloneChatProjectId(
        projectId,
        worktreeId,
      );
      if (standaloneChatProjectId) {
        const guardEntry =
          input.publishGuardId !== undefined
            ? publishGuards.get(input.publishGuardId)
            : undefined;
        const win = guardEntry?.getWindow?.() ?? options.getWindow?.() ?? null;
        if (win) {
          sendToWindow(win, IPC_CHANNELS.standaloneChatMetaUpdated, {
            projectId: standaloneChatProjectId,
            chatId,
            providerType,
          });
        }
      }
      return true;
    },
  };
}

function owner(value: WorkerPipelineOwnerResult): DaemonPipelineOwnerAnswer {
  return { result: { status: 'owner', value } };
}

const UNHANDLED: DaemonPipelineOwnerAnswer = {
  result: {
    status: 'failure',
    failureReason: null,
    message: 'This chat model-change request is not served here.',
    outputs: {},
  },
};

// The owner registry is process-wide and accepts a repeat registration
// only when it receives the same function, even across desktop runtimes.
const electronModelChangeHost = createElectronChatModelChangeOwnerHost();

export function answerElectronChatModelChangeOwnerRequest(
  envelope: WorkerPipelineHostRequest,
): Promise<DaemonPipelineOwnerAnswer> {
  return answerChatModelChangeOwnerRequest(envelope, electronModelChangeHost);
}

export async function answerChatModelChangeOwnerRequest(
  envelope: Pick<WorkerPipelineHostRequest, 'request'>,
  host: ChatModelChangeOwnerHost,
): Promise<DaemonPipelineOwnerAnswer> {
  const { request } = envelope;
  try {
    if (request.action === 'owner.chat.modelChange.prepare') {
      const prepared = await host.prepare(request);
      return owner({
        kind: 'chat.modelChange.prepare',
        ...prepared,
      });
    }
    if (request.action === 'owner.chat.modelChange.apply') {
      const applied = await host.apply(request);
      return owner({
        kind: 'chat.modelChange.apply',
        applied,
      });
    }
    return UNHANDLED;
  } catch (error) {
    logMainProcessError(
      `[chat-model-change-owner] ${request.action} failed`,
      error,
    );
    return {
      result: {
        status: 'failure',
        failureReason: null,
        message: 'Chat model-change owner hook failed.',
        outputs: {},
      },
    };
  }
}
