import {
  DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL,
  DEFAULT_LOCAL_MEMORY_MODEL,
  type PreferencesData,
} from '@canopy/protocol/preferences';
import type { ChatModel } from '@canopy/protocol/chat-models';
import {
  isThinkingLevel,
  type StandardThinkingLevel,
} from '@canopy/protocol/thinking';
import type { PreferencesLoadError as PreferencesLoadErrorDetails } from '../codec';
import {
  createDefaultSidebarNavLayout,
  isLegacyDefaultSidebarNavLayout,
} from '@canopy/protocol/sidebar';
import type {
  PreferencesUpdater,
  StoredPreferencesPayloadRead,
} from '../repository';
import { isRecord } from './field-normalizers';
import {
  isLocalModelChoice,
  normalizePersistableModelSelection,
} from './model-normalizers';
import { preferencesNormalizationEnvironment } from './normalization-environment';

export const APPROVAL_DEFAULTS_FULL_ACCESS_MIGRATION_KEY =
  'approval_defaults_full_access';

export const CLAUDE_WORKER_MODES_CANOPY_MIGRATION_KEY =
  'claude_worker_modes_canopy';

export const SIDEBAR_REMOTE_CONTROL_VISIBLE_MIGRATION_KEY =
  'sidebar_remote_control_visible';

export const SIDEBAR_MORE_PAGES_TO_MAIN_MIGRATION_KEY =
  'sidebar_more_pages_to_main';

export const CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY =
  'chat_summary_model_selection';

const LEGACY_DEFAULT_SUMMARY_MODEL = 'claude-haiku-4-5-20251001';

const SEEDED_SUMMARY_MODELS: ReadonlySet<string> = new Set([
  'haiku',
  LEGACY_DEFAULT_SUMMARY_MODEL,
]);

export const LOCAL_MEMORY_DEFAULT_ON_MIGRATION_KEY = 'local_memory_default_on';

export const SIDEBAR_MANUAL_SORT_DEFAULT_MIGRATION_KEY =
  'sidebar_manual_sort_default';

export const OPEN_APP_LINKS_IN_BUILT_IN_BROWSER_DEFAULT_MIGRATION_KEY =
  'open_app_links_in_built_in_browser_default';

export const LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY =
  'local_memory_model_from_summary';

export interface ChatSummaryModelSelectionMigrationSnapshot {
  hasPersistedPreferences: boolean;
  marker?: boolean;
  model?: unknown;
  readError?: boolean;
  source?: 'primary' | 'last-good';
  storesTaskModels?: boolean;
}

export interface LocalMemoryModelMigrationSnapshot {
  hasPersistedPreferences: boolean;
  readError?: boolean;
  source?: 'primary' | 'last-good';
  localMemoryModelSetByUser?: unknown;
  summaryModel?: unknown;
  summaryModelSetByUser?: unknown;
  summaryThinkingLevel?: unknown;
  storesTaskModels?: boolean;
}

export interface PreferenceMigrationSnapshots {
  chatSummaryModelSelection: ChatSummaryModelSelectionMigrationSnapshot;
  localMemoryModel: LocalMemoryModelMigrationSnapshot;
}

export interface PreferenceMigrationLedger {
  hasRun(key: string): Promise<boolean>;
  markRun(key: string): Promise<void>;
}
export interface PreferenceMigrationStore {
  read(): Promise<PreferencesData>;
  update(
    updater: PreferencesUpdater<PreferencesData>,
  ): Promise<PreferencesData>;
  peekLoadError(): PreferencesLoadErrorDetails | null;
  hasPersistedState(): Promise<boolean>;
  readStoredPayload(): Promise<StoredPreferencesPayloadRead>;
}
export interface PreferenceFormatMigrations {
  captureChatSummaryModelSelectionMigrationSnapshot(): Promise<ChatSummaryModelSelectionMigrationSnapshot>;
  captureLocalMemoryModelMigrationSnapshot(): Promise<LocalMemoryModelMigrationSnapshot>;
  capturePreferenceMigrationSnapshots(): Promise<PreferenceMigrationSnapshots>;
  migrateChatSummaryModelSelection(
    snapshot?: ChatSummaryModelSelectionMigrationSnapshot,
  ): Promise<void>;
  migrateApprovalDefaultsToFullAccess(
    hadPersistedPreferencesAtStartup?: boolean,
  ): Promise<void>;
  migrateClaudeWorkerModesToCanopy(): Promise<void>;
  migrateSidebarRemoteControlVisible(): Promise<void>;
  migrateSidebarMorePagesToMain(): Promise<void>;
  migrateLocalMemoryDefaultOn(): Promise<void>;
  migrateSidebarManualSortDefault(): Promise<void>;
  migrateOpenAppLinksInBuiltInBrowserDefault(): Promise<void>;
  migrateLocalMemoryModelFromSummary(
    snapshot?: LocalMemoryModelMigrationSnapshot,
  ): Promise<void>;
}

export function createPreferenceFormatMigrations(ports: {
  ledger: PreferenceMigrationLedger;
  store: PreferenceMigrationStore;
}): PreferenceFormatMigrations {
  const { ledger, store } = ports;
  let chatSummaryRecordedByEarlierLaunch: boolean | undefined;
  function chatSummaryModelSelectionSnapshot(
    read: StoredPreferencesPayloadRead,
  ): ChatSummaryModelSelectionMigrationSnapshot {
    if (read.kind === 'missing') return { hasPersistedPreferences: false };
    if (read.kind === 'unreadable') {
      return { hasPersistedPreferences: true, readError: true };
    }
    return {
      hasPersistedPreferences: true,
      source: read.source,
      marker:
        typeof read.payload.summaryModelSetByUser === 'boolean'
          ? read.payload.summaryModelSetByUser
          : undefined,
      model: read.payload.summaryModel,
      storesTaskModels: isRecord(read.payload.taskModels),
    };
  }

  async function captureChatSummaryModelSelectionMigrationSnapshot(): Promise<ChatSummaryModelSelectionMigrationSnapshot> {
    return chatSummaryModelSelectionSnapshot(await store.readStoredPayload());
  }

  async function migrateChatSummaryModelSelection(
    capturedSnapshot?: ChatSummaryModelSelectionMigrationSnapshot,
  ): Promise<void> {
    const recorded = await ledger.hasRun(
      CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY,
    );
    chatSummaryRecordedByEarlierLaunch ??= recorded;
    if (recorded) return;

    const snapshot =
      capturedSnapshot ??
      (await captureChatSummaryModelSelectionMigrationSnapshot());
    if (!snapshot.hasPersistedPreferences) {
      await ledger.markRun(CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY);
      return;
    }
    if (snapshot.readError) {
      return;
    }
    await store.read();
    if (store.peekLoadError() && snapshot.source !== 'last-good') {
      return;
    }
    const model = normalizePersistableModelSelection(snapshot.model);
    const chosen =
      model !== null && (snapshot.marker ?? !SEEDED_SUMMARY_MODELS.has(model));
    const carried =
      model !== null &&
      chosen &&
      snapshot.storesTaskModels !== true &&
      isLocalModelChoice(model)
        ? model
        : null;
    await store.update((latest) =>
      carried !== null && latest.taskModels.smallTasks === null
        ? { summaryModel: carried, summaryModelSetByUser: true }
        : null,
    );
    await ledger.markRun(CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY);
  }

  async function migrateApprovalDefaultsToFullAccess(
    hadPersistedPreferencesAtStartup?: boolean,
  ): Promise<void> {
    if (await ledger.hasRun(APPROVAL_DEFAULTS_FULL_ACCESS_MIGRATION_KEY)) {
      return;
    }

    const hadPersistedPreferences =
      hadPersistedPreferencesAtStartup ?? (await store.hasPersistedState());
    if (!hadPersistedPreferences) {
      await ledger.markRun(APPROVAL_DEFAULTS_FULL_ACCESS_MIGRATION_KEY);
      return;
    }

    await store.read();
    if (store.peekLoadError()) {
      return;
    }

    await store.update((latest) =>
      latest.approvalDefaults.worktree === 'full-access' &&
      latest.approvalDefaults.cowork === 'full-access' &&
      latest.approvalDefaults.appAdvisor === 'full-access'
        ? null
        : {
            approvalDefaults: {
              worktree: 'full-access',
              cowork: 'full-access',
              appAdvisor: 'full-access',
            },
          },
    );
    await ledger.markRun(APPROVAL_DEFAULTS_FULL_ACCESS_MIGRATION_KEY);
  }

  async function migrateClaudeWorkerModesToCanopy(): Promise<void> {
    if (await ledger.hasRun(CLAUDE_WORKER_MODES_CANOPY_MIGRATION_KEY)) {
      return;
    }

    const preferences = await store.read();
    if (
      preferences.canopyBackgroundProcessesMode !== 'terminal' &&
      preferences.pipelinesMode !== 'terminal'
    ) {
      return;
    }

    await store.update(() => ({
      ...(preferences.canopyBackgroundProcessesMode === 'terminal'
        ? { canopyBackgroundProcessesMode: 'canopy' as const }
        : {}),
      ...(preferences.pipelinesMode === 'terminal'
        ? { pipelinesMode: 'canopy' as const }
        : {}),
    }));
    await ledger.markRun(CLAUDE_WORKER_MODES_CANOPY_MIGRATION_KEY);
  }

  async function migrateSidebarRemoteControlVisible(): Promise<void> {
    if (await ledger.hasRun(SIDEBAR_REMOTE_CONTROL_VISIBLE_MIGRATION_KEY)) {
      return;
    }

    const preferences = await store.read();

    if (store.peekLoadError()) {
      return;
    }

    if (isLegacyDefaultSidebarNavLayout(preferences.sidebarNavLayout)) {
      await store.update(() => ({
        sidebarNavLayout: createDefaultSidebarNavLayout(),
      }));
    }

    await ledger.markRun(SIDEBAR_REMOTE_CONTROL_VISIBLE_MIGRATION_KEY);
  }

  async function migrateSidebarMorePagesToMain(): Promise<void> {
    if (await ledger.hasRun(SIDEBAR_MORE_PAGES_TO_MAIN_MIGRATION_KEY)) {
      return;
    }

    const preferences = await store.read();

    if (store.peekLoadError()) {
      return;
    }

    const { order, moreStartIndex } = preferences.sidebarNavLayout;
    const main = order.slice(0, moreStartIndex);
    const more = order.slice(moreStartIndex);
    const keepsEnvironments = more.includes('environments');
    const moved = more.filter((key) => key !== 'environments');
    if (moved.length > 0) {
      const nextOrder = [
        ...main,
        ...moved,
        ...(keepsEnvironments ? ['environments'] : []),
      ];
      await store.update(() => ({
        sidebarNavLayout: {
          order: nextOrder,
          moreStartIndex: nextOrder.length - (keepsEnvironments ? 1 : 0),
        },
      }));
    }

    await ledger.markRun(SIDEBAR_MORE_PAGES_TO_MAIN_MIGRATION_KEY);
  }

  async function migrateLocalMemoryDefaultOn(): Promise<void> {
    if (await ledger.hasRun(LOCAL_MEMORY_DEFAULT_ON_MIGRATION_KEY)) {
      return;
    }

    const preferences = await store.read();

    if (store.peekLoadError()) {
      return;
    }

    if (
      preferences.localMemoryEnabled === false &&
      preferences.localMemoryEnabledSetByUser !== true
    ) {
      await store.update(() => ({ localMemoryEnabled: true }));
    }

    await ledger.markRun(LOCAL_MEMORY_DEFAULT_ON_MIGRATION_KEY);
  }

  async function migrateSidebarManualSortDefault(): Promise<void> {
    if (await ledger.hasRun(SIDEBAR_MANUAL_SORT_DEFAULT_MIGRATION_KEY)) {
      return;
    }

    const preferences = await store.read();

    if (store.peekLoadError()) {
      return;
    }

    if (preferences.sidebarProjectSortMode === 'last-updated') {
      await store.update(() => ({ sidebarProjectSortMode: 'manual' }));
    }

    await ledger.markRun(SIDEBAR_MANUAL_SORT_DEFAULT_MIGRATION_KEY);
  }

  async function migrateOpenAppLinksInBuiltInBrowserDefault(): Promise<void> {
    if (
      await ledger.hasRun(
        OPEN_APP_LINKS_IN_BUILT_IN_BROWSER_DEFAULT_MIGRATION_KEY,
      )
    ) {
      return;
    }

    const preferences = await store.read();

    if (store.peekLoadError()) {
      return;
    }

    if (preferences.openAppLinksInBuiltInBrowser === false) {
      await store.update(() => ({ openAppLinksInBuiltInBrowser: true }));
    }

    await ledger.markRun(
      OPEN_APP_LINKS_IN_BUILT_IN_BROWSER_DEFAULT_MIGRATION_KEY,
    );
  }

  function localMemoryModelSnapshot(
    read: StoredPreferencesPayloadRead,
  ): LocalMemoryModelMigrationSnapshot {
    if (read.kind === 'missing') return { hasPersistedPreferences: false };
    if (read.kind === 'unreadable') {
      return { hasPersistedPreferences: true, readError: true };
    }
    return {
      hasPersistedPreferences: true,
      source: read.source,
      localMemoryModelSetByUser: read.payload.localMemoryModelSetByUser,
      summaryModel: read.payload.summaryModel,
      summaryModelSetByUser: read.payload.summaryModelSetByUser,
      summaryThinkingLevel: read.payload.summaryThinkingLevel,
      storesTaskModels: isRecord(read.payload.taskModels),
    };
  }

  async function captureLocalMemoryModelMigrationSnapshot(): Promise<LocalMemoryModelMigrationSnapshot> {
    return localMemoryModelSnapshot(await store.readStoredPayload());
  }

  async function capturePreferenceMigrationSnapshots(): Promise<PreferenceMigrationSnapshots> {
    const read = await store.readStoredPayload();
    return {
      chatSummaryModelSelection: chatSummaryModelSelectionSnapshot(read),
      localMemoryModel: localMemoryModelSnapshot(read),
    };
  }

  async function migrateLocalMemoryModelFromSummary(
    capturedSnapshot?: LocalMemoryModelMigrationSnapshot,
  ): Promise<void> {
    if (await ledger.hasRun(LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY)) {
      return;
    }

    const snapshot =
      capturedSnapshot ?? (await captureLocalMemoryModelMigrationSnapshot());
    if (!snapshot.hasPersistedPreferences) {
      await ledger.markRun(LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY);
      return;
    }
    if (snapshot.readError) {
      return;
    }
    await store.read();
    if (store.peekLoadError() && snapshot.source !== 'last-good') {
      return;
    }

    const choice =
      snapshot.localMemoryModelSetByUser === true
        ? null
        : localMemoryModelFromSummary(snapshot);
    if (choice !== null && !readsModelsChoices(snapshot, choice.model)) {
      await store.update((latest) =>
        replacesLocalMemoryModel(latest, choice.model)
          ? null
          : {
              localMemoryModel: choice.model,
              localMemoryModelSetByUser: true,
              ...(choice.thinkingLevel === undefined
                ? {}
                : { localMemoryThinkingLevel: choice.thinkingLevel }),
            },
      );
    }
    await ledger.markRun(LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY);
  }

  function readsModelsChoices(
    snapshot: LocalMemoryModelMigrationSnapshot,
    model: ChatModel,
  ): boolean {
    if (snapshot.storesTaskModels !== true) return false;
    return !(
      isLocalModelChoice(model) && chatSummaryRecordedByEarlierLaunch !== false
    );
  }

  function replacesLocalMemoryModel(
    latest: PreferencesData,
    model: ChatModel,
  ): boolean {
    return (
      isLocalModelChoice(latest.localMemoryModel) && !isLocalModelChoice(model)
    );
  }

  function localMemoryModelFromSummary(
    snapshot: LocalMemoryModelMigrationSnapshot,
  ): { model: ChatModel; thinkingLevel?: StandardThinkingLevel } | null {
    const summaryModel = normalizePersistableModelSelection(
      snapshot.summaryModel,
    );
    if (summaryModel === null) return null;
    const summaryThinkingLevel = isThinkingLevel(snapshot.summaryThinkingLevel)
      ? snapshot.summaryThinkingLevel
      : undefined;
    const facts = preferencesNormalizationEnvironment();
    if (facts.isOllamaModel(summaryModel)) {
      return { model: summaryModel, thinkingLevel: summaryThinkingLevel };
    }
    const chosen =
      typeof snapshot.summaryModelSetByUser === 'boolean'
        ? snapshot.summaryModelSetByUser
        : !SEEDED_SUMMARY_MODELS.has(summaryModel);
    if (!chosen) return null;
    switch (facts.provider(summaryModel)) {
      case 'codex':
        return { model: DEFAULT_LOCAL_MEMORY_MODEL, thinkingLevel: 'high' };
      case 'claude':
        return {
          model: DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL,
          thinkingLevel: 'high',
        };
      default:
        return { model: summaryModel, thinkingLevel: summaryThinkingLevel };
    }
  }
  return {
    captureChatSummaryModelSelectionMigrationSnapshot,
    migrateChatSummaryModelSelection,
    migrateApprovalDefaultsToFullAccess,
    migrateClaudeWorkerModesToCanopy,
    migrateSidebarRemoteControlVisible,
    migrateSidebarMorePagesToMain,
    migrateLocalMemoryDefaultOn,
    migrateSidebarManualSortDefault,
    migrateOpenAppLinksInBuiltInBrowserDefault,
    captureLocalMemoryModelMigrationSnapshot,
    capturePreferenceMigrationSnapshots,
    migrateLocalMemoryModelFromSummary,
  };
}
