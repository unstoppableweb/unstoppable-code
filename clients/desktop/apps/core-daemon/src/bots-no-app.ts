import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  AppAdvisorInstructionsChangedError,
  type AppAdvisorInstructionsStore,
} from '@canopy/core-runtime/node/app-advisor';
import type { LabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import type { CoreBotsModuleResult } from '@canopy/core-runtime/node/bots/module';
import {
  BotRegistryError,
  readBotRegistryLoadState,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { PipelineHostUnavailableError } from '@canopy/core-runtime/node/pipeline';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { UnsupportedInstructionLayoutError } from '@canopy/core-runtime/node/workspace/instruction-files';
import {
  CoreAppAdvisorInstructionsSaveParamsSchema,
  WorkerPipelineOwnerRequestSchema,
  WorkerPipelineOwnerResultSchema,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import type { DaemonBotsModuleOptions } from './bots';
import type { DaemonAgentHost } from './agent-host';
import { ensurePrimaryWithoutApp } from './bots-no-app-primary';
import { assertDerivedChatStorageConfined } from './chat-host-reads';

export interface BotLocalServices {
  readonly liveEnabled: () => boolean;
  readonly instructions: AppAdvisorInstructionsStore;
  readonly context?: Pick<DaemonWorkspaceContextStore, 'hold'>;
  readonly chatHost?: () => Pick<DaemonAgentHost, 'repository'> | undefined;
}

export interface BotLocalHost {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly core: CoreBotsModuleResult;
  readonly local: BotLocalServices;
  readonly check: () => void;
}

export type AnswerBotWithoutApp = (
  request: WorkerPipelineOwnerRequest,
  signal?: AbortSignal,
) => Promise<WorkerPipelineOwnerResult>;

export function botAnswersWithoutApp(
  options: DaemonBotsModuleOptions,
  core: CoreBotsModuleResult,
  gate: LabsChoicesBotsGate,
): AnswerBotWithoutApp {
  return async (request, signal) => {
    if (request.action === 'owner.bots.approvalsChanged')
      return { kind: 'bots.approvalsChanged' };
    const local = options.noApp;
    if (!local) throw new PipelineHostUnavailableError();
    const check = (): void => {
      signal?.throwIfAborted();
      if (!gate.isEnabled() || !local.liveEnabled())
        throw new BotRegistryError('experiment_off');
    };
    WorkerPipelineOwnerRequestSchema.parse(request);
    await gate.refresh();
    check();
    if (
      request.action === 'owner.bots.legacyMigration.ensurePrimary' &&
      !options.getChatRepository
    )
      throw new PipelineHostUnavailableError();
    const answer = await answerLocally(
      { dataRoot: options.dataRoot, os: options.os, core, local, check },
      request,
    );
    return WorkerPipelineOwnerResultSchema.parse(answer);
  };
}

async function botChatRepository(
  host: BotLocalHost,
  scope: { projectId: string; worktreeId: string },
): Promise<ChatStateV2Repository> {
  const repository = host.local.chatHost?.()?.repository?.();
  if (!repository) throw new PipelineHostUnavailableError();
  await assertDerivedChatStorageConfined(host.dataRoot, {
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  host.check();
  return repository;
}

async function answerLocally(
  host: BotLocalHost,
  request: WorkerPipelineOwnerRequest,
): Promise<WorkerPipelineOwnerResult> {
  const { core, local, check } = host;
  switch (request.action) {
    case 'owner.bots.readPrimary': {
      const { record } = await readBotRegistryLoadState(
        core.store,
        request.botId,
        { readOnly: true },
      );
      check();
      return {
        kind: 'bots.readPrimary',
        primary:
          !record || record.deletedAt !== null || record.primaryChatId === null
            ? null
            : {
                projectId: projectIdForBotId(record.botId),
                worktreeId: BOT_PRIMARY_SCOPE_ID,
                chatId: record.primaryChatId,
              },
      };
    }
    case 'owner.bots.legacyMigration.ensurePrimary':
      await ensurePrimaryWithoutApp(host, request.botId);
      return { kind: 'bots.legacyMigration.ensurePrimary' };
    case 'owner.bots.instructions.read': {
      const kind = 'bots.instructions.read';
      if (request.botId !== APP_ADVISOR_BOT_ID)
        return { kind, outcome: { kind: 'unknown_bot' } };
      try {
        const draft = await local.instructions.load(check);
        return { kind, outcome: { kind: 'loaded', ...draft } };
      } catch (error) {
        if (error instanceof UnsupportedInstructionLayoutError)
          return { kind, outcome: { kind: 'unsupported_layout' } };
        throw error;
      }
    }
    case 'owner.bots.instructions.save': {
      const kind = 'bots.instructions.save';
      if (request.botId !== APP_ADVISOR_BOT_ID)
        return { kind, outcome: { kind: 'unknown_bot' } };
      const params = CoreAppAdvisorInstructionsSaveParamsSchema.parse({
        content: request.content,
        revision: request.revision,
      });
      try {
        const revision = await local.instructions.save(params, check);
        return { kind, outcome: { kind: 'saved', revision } };
      } catch (error) {
        if (error instanceof AppAdvisorInstructionsChangedError)
          return { kind, outcome: { kind: 'conflict' } };
        if (error instanceof UnsupportedInstructionLayoutError)
          return { kind, outcome: { kind: 'unsupported_layout' } };
        throw error;
      }
    }
    case 'owner.bots.proposal.brief.held': {
      const { botId, ids } = request.brief;
      const { record } = await readBotRegistryLoadState(core.store, botId, {
        readOnly: true,
      });
      check();
      if (!record) throw new Error('The Bot registry does not show this Bot.');
      const kind = 'bots.proposal.brief.held';
      const chatId = record.primaryChatId;
      if (record.deletedAt !== null || chatId === null)
        return { kind, held: false };
      const scope = {
        projectId: projectIdForBotId(botId),
        worktreeId: BOT_PRIMARY_SCOPE_ID,
      };
      const repository = await botChatRepository(host, scope);
      const receipt = (await repository.getReceipt(scope, ids.commandId))
        ?.agentSendAcceptance;
      if (receipt)
        return { kind, held: receipt.acceptedInputId === ids.userMessageId };
      const state = await repository.getState(scope, {
        chatIds: [chatId],
        pageOnly: true,
      });
      const queued = state.runtimeByChatId[chatId]?.queuedMessages?.some(
        (row) => row.request.userMessageId === ids.userMessageId,
      );
      const tab = state.tabsFile.tabs.find((row) => row.id === chatId);
      return {
        kind,
        held:
          queued ||
          tab?.messages.some((row) => row.id === ids.userMessageId) ||
          (await repository.hasMessage(scope, chatId, ids.userMessageId)),
      };
    }
    default:
      throw new PipelineHostUnavailableError();
  }
}
