import { createHash, randomUUID } from 'node:crypto';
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
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../services/chat-queue-service';

export interface ChatModelChangePublishGuardEntry {
  readonly canCommit?: () => boolean;
  readonly getWindow?: () => BrowserWindow | null;
}

const publishGuards = new Map<string, Set<ChatModelChangePublishGuardEntry>>();

function publishGuardOf(
  id: string,
):
  | (ChatModelChangePublishGuardEntry & { readonly paired: boolean })
  | undefined {
  const entries = Array.from(publishGuards.get(id) ?? []);
  if (entries.length === 0) return undefined;
  const checks = entries.flatMap(({ canCommit }) =>
    canCommit ? [canCommit] : [],
  );
  const getWindow = entries
    .map((entry) => entry.getWindow)
    .reverse()
    .find((each) => each !== undefined);
  return {
    ...(checks.length > 0 && {
      canCommit: (): boolean => checks.every((check) => check()),
    }),
    ...(getWindow && { getWindow }),
    paired: checks.length > 0,
  };
}

export function registerChatModelChangePublishGuard(
  entry: ChatModelChangePublishGuardEntry,
  key?: readonly string[],
): { readonly id: string; dispose(): void } {
  const id = `mc-guard-${
    key === undefined
      ? randomUUID()
      : createHash('sha256').update(JSON.stringify(key)).digest('hex')
  }`;
  const registered: ChatModelChangePublishGuardEntry = { ...entry };
  const running =
    publishGuards.get(id) ?? new Set<ChatModelChangePublishGuardEntry>();
  running.add(registered);
  publishGuards.set(id, running);
  return {
    id,
    dispose: (): void => {
      running.delete(registered);
      if (running.size === 0 && publishGuards.get(id) === running)
        publishGuards.delete(id);
    },
  };
}

export function chatModelChangePublishGuardIsPaired(id: string): boolean {
  return publishGuardOf(id)?.paired ?? true;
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
  readonly ask?: 'paired';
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
  readonly paired?: boolean;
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
  const host: ChatModelChangeOwnerHost = {
    prepare: (input) => {
      if (input.publishGuardId !== undefined) {
        const guard = publishGuardOf(input.publishGuardId);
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
      if (isMainChatQueueAdmitted())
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
            ? publishGuardOf(input.publishGuardId)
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
  return {
    ...host,
    prepare: async (input) => {
      const prepared = await host.prepare(input);
      return input.ask !== 'paired' || input.publishGuardId === undefined
        ? prepared
        : {
            ...prepared,
            paired: chatModelChangePublishGuardIsPaired(input.publishGuardId),
          };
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
