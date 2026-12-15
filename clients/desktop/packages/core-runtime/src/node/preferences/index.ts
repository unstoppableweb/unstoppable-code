export type {
  PreferencesDocument,
  PreferencesDocumentSlot,
  PreferencesLog,
} from './document';
export type {
  PreferencesCodec,
  PreferencesReadView,
  PreferencesLoadError,
  PreferencesLoadErrorReason,
  PreferencesMergeContext,
} from './codec';
export type {
  StoredPreferencesPayloadRead,
  PreferencesChange,
  PreferencesUpdateContext,
  PreferencesUpdater,
  PreferencesAuthorityRead,
  PreferencesGenerationStamp,
  PreferencesRepositoryHooks,
  PreferencesRepositoryOptions,
  PreferencesRepository,
  PreferencesOwnerRepository,
} from './repository';
export { createPreferencesRepository } from './repository';
export {
  documentEnablementChain,
  enablementSnapshotOfCommit,
  expectedEnablementGenerationFromSnapshot,
  isPreferencesEnablementChainUnbroken,
  type ExpectedEnablementGeneration,
  type PreferencesEnablementChain,
  type PreferencesEnablementSnapshot,
} from './generation';
export {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  type ClientLocalPreferenceKey,
} from './client-local-keys';
export {
  pickStoredKeys,
  preserveStoredKeys,
  type WithStoredKeys,
} from './preserve-stored-keys';
export {
  configInvalidArgumentError,
  configNamespaceDocument,
  configNotServedError,
  configUnavailableStateError,
  isConfigReadOnlyPreferenceNamespace,
  isConfigWritableNamespace,
  projectConfigGitNamespace,
  projectConfigPreferenceNamespace,
  projectReadOnlyPreferenceNamespace,
  readConfigNamespaceDocument,
  storedClientLocalValues,
  type ClientLocalPreferences,
  type ConfigPreferenceNamespace,
  type ConfigReadOnlyPreferenceNamespace,
  type CoreConfigNamespaceReadHost,
  type DomainPreferencesData,
  type StoredDomainPreferences,
} from './domain-preferences';
export {
  PREFERENCES_BACKUPS_FOLDER,
  PREFERENCES_FAMILY_FILES,
  PREFERENCES_NAMESPACE_ID,
  PREFERENCES_OWNER_RECORDS_FOLDER,
} from './family';
export type {
  PreferencesBackupOptions,
  PreferencesNewerLoss,
  PreferencesRestoreOptions,
  PreferencesRestoreResult,
} from './preferences-backup';
// The backup, pre-format copy and downgrade restore runtimes are their own
// subpaths (`./preferences-backup`, `./pre-format-backup`, `./reset-restore`),
// so Electron main, which never runs them, does not load them through here.
export type {
  PreFormatV2BackupOptions,
  PreFormatV2BackupOutcome,
} from './pre-format-backup';
export type {
  DowngradeResetRestore,
  DowngradeResetRestoreOptions,
} from './reset-restore';
