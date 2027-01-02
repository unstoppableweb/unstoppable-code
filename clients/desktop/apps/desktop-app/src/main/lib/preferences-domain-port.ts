import {
  storedClientLocalValues,
  type ExpectedEnablementGeneration,
  type PreferencesChange,
  type PreferencesRepository,
  type PreferencesUpdater,
} from '@canopy/core-runtime/node/preferences';
import type { StoredDomainPreferences } from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import type { LegacyClientLocalRead } from './client-preferences-store';

export interface ObservedClaudeModForeignEffect {
  readonly reload: 'all' | 'skipped';
  readonly bumpConsentEpoch: boolean;
  readonly consentEpochAlreadyBumped?: boolean;
}

export type DomainPreferencesWriteRoute = 'caller' | 'internal';

export interface DomainPreferencesUpdateOptions {
  readonly route: DomainPreferencesWriteRoute;
  readonly conditional?: boolean;
  readonly isClientOnly?: () => boolean;
  readonly expectedEnablement?: ExpectedEnablementGeneration;
}

export class PreferencesEnablementChainBrokenError extends Error {
  constructor() {
    super('Workflow enablement changed since it was read; nothing was saved.');
    this.name = 'PreferencesEnablementChainBrokenError';
  }
}

export interface PortPreferencesChange<T> extends PreferencesChange<T> {
  readonly unread?: true;
}

export type StoredProductAnalyticsChoice =
  | 'allowed'
  | 'denied'
  | 'unconfirmed'
  | 'denial-journal-unreadable';

type RepositoryMembers =
  | 'readStoredPayload'
  | 'read'
  | 'readAuthority'
  | 'hasPersistedState'
  | 'stampGeneration'
  | 'runSerialized'
  | 'flush'
  | 'idle'
  | 'isRecoveryLatched'
  | 'peekLoadError'
  | 'acknowledgeLoadError'
  | 'migrationTimestamp'
  | 'resetForTests';

export interface PreferencesPort<T extends object> extends Pick<
  PreferencesRepository<T>,
  RepositoryMembers
> {
  update(
    updater: PreferencesUpdater<T>,
    onCommitted: ((committed: T) => void) | undefined,
    options: DomainPreferencesUpdateOptions,
  ): Promise<PortPreferencesChange<T>>;
  readLegacyClientLocal(): Promise<LegacyClientLocalRead>;
  readStoredProductAnalyticsChoice(): Promise<StoredProductAnalyticsChoice>;
  refresh?(): Promise<void>;
  drain?(): Promise<void>;
  hasPendingOverlay(): Promise<boolean>;
  projectReadOnly?(signal?: AbortSignal): Promise<{
    readonly base: T;
    readonly projected: T;
  }>;
  isDaemonOwned(): boolean;
  migrateNotificationOffer?(): Promise<T>;
}

export type DomainPreferencesPort = PreferencesPort<StoredDomainPreferences>;

type DomainPreferencesRepository =
  PreferencesRepository<StoredDomainPreferences>;

export interface InProcessDomainPreferencesSources {
  readonly readStoredProductAnalyticsChoice: () => Promise<StoredProductAnalyticsChoice>;
}

export function createInProcessDomainPreferences(
  repository: DomainPreferencesRepository,
  sources: InProcessDomainPreferencesSources,
): DomainPreferencesPort {
  return {
    readStoredPayload: () => repository.readStoredPayload(),
    read: (view) => repository.read(view),
    readAuthority: (options) => repository.readAuthority(options),
    hasPersistedState: () => repository.hasPersistedState(),
    update: (updater, onCommitted) => repository.update(updater, onCommitted),
    stampGeneration: (isStopped) => repository.stampGeneration(isStopped),
    runSerialized: (operation) => repository.runSerialized(operation),
    flush: () => repository.flush(),
    idle: () => repository.idle(),
    isRecoveryLatched: () => repository.isRecoveryLatched(),
    peekLoadError: () => repository.peekLoadError(),
    acknowledgeLoadError: () => repository.acknowledgeLoadError(),
    migrationTimestamp: () => repository.migrationTimestamp(),
    resetForTests: () => repository.resetForTests(),
    readLegacyClientLocal: async () => {
      const stored = await repository.read('persisted');
      if (repository.isRecoveryLatched())
        return { kind: 'pending', served: storedClientLocalValues(stored) };
      if (!(await repository.hasPersistedState())) return { kind: 'missing' };
      return { kind: 'read', values: storedClientLocalValues(stored) };
    },
    readStoredProductAnalyticsChoice: () =>
      sources.readStoredProductAnalyticsChoice(),
    hasPendingOverlay: () => Promise.resolve(false),
    isDaemonOwned: () => false,
  };
}

export interface DomainPreferencesSelection {
  readonly daemon?: DomainPreferencesPort;
}

export function selectDomainPreferences(
  repository: DomainPreferencesRepository,
  sources: InProcessDomainPreferencesSources,
  selection: DomainPreferencesSelection = {},
): DomainPreferencesPort {
  return (
    selection.daemon ?? createInProcessDomainPreferences(repository, sources)
  );
}
