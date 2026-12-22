export { decideBotStartModel } from './bot-start-model';
export {
  DEFAULT_CLOSE_TO_TRAY,
  DEFAULT_DOMAIN_PREFERENCES,
  DEFAULT_CLIENT_LOCAL_PREFERENCES,
  DEFAULT_PREFERENCES,
} from './defaults';
export {
  defaultBotChoicePatch,
  readDefaultBotModel,
  readSeededDefaultBotSelection,
  seedDefaultBotModelPreferences,
} from './default-bot-model';
export {
  normalizeLastActiveContext,
  isBrowserDrawerTabId,
  isBranchNamePrefixMode,
  isPrInstructionMode,
  isThemeName,
  isColorMode,
  isSidebarAppearance,
  isWorktreeDiffStatsStyle,
  isScrollbarBehavior,
  isChatEnrichmentMode,
  buildOnboardingProfileFields,
  isAiCreditsRoutingMode,
  isChatBillingFramework,
  normalizeTelemetrySharing,
  normalizeUsageData,
  normalizeString,
  isChatInterfaceMode,
  isBackgroundProcessMode,
  createDefaultModelDefaultsByProvider,
  createEmptyPluginSelections,
  normalizeFileLabels,
  normalizePlanDetectionPreferences,
  normalizeActivationQuietHours,
  isRecord,
  isTerminalShellProfileId,
  normalizeTerminalPresets,
  normalizeCodexCompatDisabledPlugins,
  normalizeBoolean,
  normalizeGlobalFocusShortcut,
} from './field-normalizers';
export {
  normalizeWindowBounds,
  normalizeAppAdvisorDialogBounds,
  normalizeBranchDisplayMappings,
  normalizeChatTabPluginSelections,
  normalizeInAppNotifications,
  normalizeOsNotifications,
  normalizeNativeProviderAccounts,
  normalizeOptInTimestamp,
  normalizeDataSharingOptInHints,
  normalizeDataSharingOptInHistory,
  preserveLegacyPlanModeInput,
  legacyNotificationAnswer,
  normalizeAccountProxyConnection,
  normalizePendingInstalledItemUninstalls,
  normalizeParkedCodexPlugins,
  normalizeChatDetailPreference,
} from './record-normalizers';
export {
  normalizeThinkingLevel,
  normalizeOptionalThinkingLevel,
  type ModelSelectionValidation,
  normalizeApprovalDefaults,
  normalizeProviderModelConfigDefaults,
  normalizeDefaultProvider,
  normalizeLastResolvedLaneByScope,
  normalizePersistableModelSelection,
  normalizePersistableModelSelectionOrDefault,
  normalizeUserSelectedModel,
  normalizePersistablePipelineAdvisorModelOrDefault,
  normalizeFiniteNumber,
  clampNumber,
  normalizeCodeGraphPreferences,
  normalizeLayoutPreferences,
  normalizeProviderDefaults,
  normalizeRuntimeLimits,
} from './model-normalizers';
export {
  type PreferenceMergeContext,
  mergePreferenceUpdate,
} from './merge-preference-update';
export {
  APPROVAL_DEFAULTS_FULL_ACCESS_MIGRATION_KEY,
  CLAUDE_WORKER_MODES_CANOPY_MIGRATION_KEY,
  SIDEBAR_REMOTE_CONTROL_VISIBLE_MIGRATION_KEY,
  SIDEBAR_MORE_PAGES_TO_MAIN_MIGRATION_KEY,
  CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY,
  LOCAL_MEMORY_DEFAULT_ON_MIGRATION_KEY,
  SIDEBAR_MANUAL_SORT_DEFAULT_MIGRATION_KEY,
  OPEN_APP_LINKS_IN_BUILT_IN_BROWSER_DEFAULT_MIGRATION_KEY,
  LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY,
  type ChatSummaryModelSelectionMigrationSnapshot,
  type LocalMemoryModelMigrationSnapshot,
  type PreferenceMigrationSnapshots,
  type PreferenceMigrationLedger,
  type PreferenceMigrationStore,
  type PreferenceFormatMigrations,
  createPreferenceFormatMigrations,
} from './preference-format-migrations';
export {
  inspectPreferencesPayload,
  DESKTOP_PREFERENCES_CODEC,
} from './desktop-preferences-codec';
// The daemon's preferences record codec is `./record-codec`, so Electron main,
// which never reads that record, does not load it through this entry.
export {
  installPreferencesNormalizationEnvironment,
  preferencesNormalizationEnvironment,
} from './normalization-environment';
export {
  normalizeOrgSharingNoticesSeen,
  normalizeDomainPreferences,
} from './normalize-preferences';
export { modelPreferenceFallbacks } from './model-fallbacks';
export {
  normalizeTerminalSettingsRevision,
  nextTerminalSettingsRevision,
} from './terminal-settings';
