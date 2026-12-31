import type { BotId } from '@canopy/protocol/chat-targets';
import {
  createSharedBotImporter as createCoreSharedBotImporter,
  type SharedBotFetchFailureStatus,
  type PendingImportStore,
  type SharedBotCopyStepsDependencies,
  type SharedBotImporter,
  type SharedBotInspectDependencies,
} from '@canopy/core-runtime/node/bots/share/inspect-import';
import type {
  BotCreateRequest,
  BotCreateResponse,
} from '@canopy/desktop-shared/lib/bot-proposals';
import type {
  BotShareImportRequest,
  SharedBotSource,
} from '@canopy/protocol/bots/share-desktop';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
} from '@canopy/desktop-shared/types';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import {
  passesSharedWorkflowGate,
  type SharedBotWorkflowRoutineDependencies,
} from '../share/bot-workflow-routine-install';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import type { BotSettingsPatch } from '../bot-settings';
import { selectedPluginRefs } from '../../plugins/shared-plugin-identity';

const cloudFetchFailureStatus: SharedBotFetchFailureStatus = (error) => {
  if (!(error instanceof CanopyCloudClientError)) return null;
  if (error.code === 'missing-api-key') return 'missing_credential';
  return error.status ?? null;
};

export interface SharedBotImportDependencies
  extends
    SharedBotInspectDependencies,
    Omit<
      SharedBotCopyStepsDependencies,
      'pendingImports' | 'createBot' | 'selectedPluginRefs'
    > {
  pendingImports: PendingImportStore;
  createBot: (request: BotCreateRequest) => Promise<BotCreateResponse>;
  readInstructions: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<unknown>;
  flushInstructions: (botId: BotId) => Promise<unknown>;
  updateSettings: (botId: BotId, patch: BotSettingsPatch) => Promise<unknown>;
  createRoutine: SharedBotWorkflowRoutineDependencies['createRoutine'];
  workflowRoutines: Omit<SharedBotWorkflowRoutineDependencies, 'createRoutine'>;
  reportInstalled: (install: {
    readonly source: SharedBotSource;
    readonly audience: NonNullable<BotShareImportRequest['linkAudience']>;
    readonly account: string;
  }) => Promise<void>;
  now: () => Date;
}

export function createSharedBotImporter(
  dependencies: SharedBotImportDependencies,
): SharedBotImporter {
  return createCoreSharedBotImporter({
    ...dependencies,
    fetchFailureStatus: cloudFetchFailureStatus,
    selectedPluginRefs,
    validateCreateRequest: validateAutomationCreateRequest,
    localPromptModelFields,
    passesGate: passesSharedWorkflowGate,
  });
}
