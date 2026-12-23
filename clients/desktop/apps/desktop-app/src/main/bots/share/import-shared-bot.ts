/**
 * Add a shared Bot (CAN-9527): read a share for the install modal, then add
 * the person's own copy of exactly the version the modal showed. CAN-9910
 * BS-6b: the Add and its rules live in `@canopy/core-runtime/node/bots`
 * (`createSharedBotImporter`, `share/inspect-import.ts`); this binds main's
 * ports: the cloud client's fetch errors, the plugin-name match, the create
 * check, the model-field split and the one workflow gate.
 */
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  createSharedBotImporter as createCoreSharedBotImporter,
  type LoadedSharedBot,
  type SharedBotFetchFailureStatus,
  type PendingImportStore,
  type SharedBotCopyStepsDependencies,
  type SharedBotImporter,
  type SharedBotInspectDependencies,
} from '@canopy/core-runtime/node/bots/share/inspect-import';
import { provenance as sharedBotProvenance } from '@canopy/core-runtime/node/bots/share/routine-install';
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
} from './bot-workflow-routine-install';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import type { BotInstalledFrom, BotSettingsPatch } from '../bot-settings';
import { selectedPluginRefs } from '../../plugins/shared-plugin-identity';

// The review half lives in `@canopy/core-runtime` (CAN-9910); these names
// stay importable from here.
export {
  sharedBotCloudId,
  type FetchedSharedBot,
  type ImportReceipt,
  type PendingImport,
  type PendingImportStore,
  type SharedBotImporter,
  type SharedBotPluginSelection,
  type SharedBotPluginsOnComputer,
} from '@canopy/core-runtime/node/bots/share/inspect-import';

/**
 * Rejects from `fetch` are `CanopyCloudClientError`s: a refusal's status, or
 * `missing-api-key` when no person is signed in for a scoped read.
 */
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
  /** Imports that started a create and have not finished, by share. */
  pendingImports: PendingImportStore;
  /**
   * `createBotAsPerson` under the import's own key scope. The importer
   * sends no instructions: it saves them itself, after its account check.
   */
  createBot: (request: BotCreateRequest) => Promise<BotCreateResponse>;
  readInstructions: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<unknown>;
  /**
   * Rule P: resolves only once the Bot's instruction files and the folders
   * holding them are flushed; a rejection keeps the pending import, with
   * the instructions not yet recorded as saved, for the next Add.
   */
  flushInstructions: (botId: BotId) => Promise<unknown>;
  /**
   * Rule P: resolves only once the write is on disk (file and folder
   * synced); a rejection, including an unconfirmed flush, keeps the pending
   * import for the next Add to finish.
   */
  updateSettings: (botId: BotId, patch: BotSettingsPatch) => Promise<unknown>;
  /**
   * CAN-9833: saves one routine off and held under its key, or finds the
   * one already there (`AutomationsService.create` with `sharedBotImport`).
   */
  createRoutine: SharedBotWorkflowRoutineDependencies['createRoutine'];
  /**
   * CAN-9550 slice 3: the stores a workflow routine is written to; routine
   * creates go through `createRoutine`.
   */
  workflowRoutines: Omit<SharedBotWorkflowRoutineDependencies, 'createRoutine'>;
  /**
   * Rule O: counts the install of a copy this Add created from a share
   * link, as `account` (the account the Add started as), or not at all.
   * Best effort: never throws, and the Add never waits for it.
   */
  reportInstalled: (install: {
    readonly source: SharedBotSource;
    readonly audience: NonNullable<BotShareImportRequest['linkAudience']>;
    readonly account: string;
  }) => Promise<void>;
  now: () => Date;
}

/**
 * The provenance of `loaded` on `botId`; S7b's Update writes it too (U10).
 * CAN-9910 BS-5: built in `@canopy/core-runtime/node/bots`, with main's
 * create check and model-field split for the copy baseline (rule R5).
 */
export function provenance(
  botId: BotId,
  loaded: Pick<LoadedSharedBot, 'source' | 'document' | 'contentHash'>,
  installedName: string,
  installedAt: Date,
): BotInstalledFrom {
  return sharedBotProvenance(botId, loaded, installedName, installedAt, {
    validateCreateRequest: validateAutomationCreateRequest,
    localPromptModelFields,
  });
}

/**
 * The Add (`createSharedBotImporter` in core, which holds its rules) on
 * main's ports. They are set after the caller's dependencies, so no caller
 * replaces them.
 */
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
