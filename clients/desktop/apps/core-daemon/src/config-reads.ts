import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createConfigCommitEvents } from '@canopy/core-runtime/node/preferences/commit-events';
import {
  readAppAdvisorConfigValue,
  readConfigNamespaceDocument,
} from '@canopy/core-runtime/node/preferences/config-namespaces';
import {
  createDaemonPreferences,
  type DaemonPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import { createCoreConfigDocumentHandlers } from '@canopy/core-runtime/node/preferences/document-handlers';
import type { PreferencesLog } from '@canopy/core-runtime/node/preferences/document';
import {
  DEFAULT_PREFERENCES,
  DESKTOP_PREFERENCES_CODEC,
  installPreferencesNormalizationEnvironment,
} from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CONFIG_GRANTS,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_CONFIG_QUERY_DEFINITIONS,
  type ConfigGetResult,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

/** What a proven desktop peer gets for the read-only config module (CAN-3166). */
export const DAEMON_CONFIG_READ_CALLER_GRANTS = [CONFIG_GRANTS.read] as const;

export interface DaemonConfigReadOptions {
  /** The canonical data root holding `preferences.json` and `app-workspaces/`. */
  readonly dataRoot: string;
  /** The host platform for preferences normalization facts. */
  readonly platform: string;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  readonly log: PreferencesLog;
  /**
   * The active preferences document when the daemon owns writes; when present,
   * `preferenceDocument.module` already registers `core.config.document.get`
   * and `core.config.legacyClientLocal.get`, so this module registers only
   * `core.config.get` over the same document.
   */
  readonly existingPreferences?: DaemonPreferences;
}

/**
 * `core.config.get` (whose error schema declares it) carries the runtime's
 * not-admitted code, so a window's read can refuse instead of reading in
 * Electron main (CAN-9913 L7 C1). The document reads stay code-free.
 */
function configReadsStopped(notAdmitted = false): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer reads configuration.',
    ...(notAdmitted ? { code: CANOPY_NOT_ADMITTED_CODE } : {}),
    retry: { kind: 'never' },
  });
}

export interface DaemonConfigReadService {
  readonly module: RuntimeModule;
  readonly readTyped: () => Promise<{
    preferences: PreferencesData;
    authority: 'ok' | 'absent' | 'unreadable';
  }>;
}

/**
 * Strictly read-only `core.config.*` query handlers on the core daemon
 * (CAN-3166). While `preferences` remains `transitionOwner: legacy`, every
 * read uses `readMayRecover: () => false` and never writes to disk; write
 * instructions stay unregistered until CAN-8422 transfers writer authority.
 */
export function createDaemonConfigReadService(
  options: DaemonConfigReadOptions,
): DaemonConfigReadService {
  let stopped = false;
  const ownsDocumentQueries = options.existingPreferences === undefined;
  let preferences: DaemonPreferences;
  if (options.existingPreferences) {
    preferences = options.existingPreferences;
  } else {
    // Mutually exclusive with `preferences.ts` (`existingPreferences` is set
    // whenever the daemon-owned preferences module is composed), so this
    // process-global normalization environment is installed at most once.
    installPreferencesNormalizationEnvironment(
      createDaemonPreferenceModelFacts({ platform: options.platform }),
    );
    preferences = createDaemonPreferences({
      dataRoot: options.dataRoot,
      codec: DOMAIN_PREFERENCES_RECORD_CODEC,
      usageDataKeys: USAGE_DATA_KEYS,
      syncDirectory: options.syncDirectory,
      ownership: STORAGE_OWNERSHIP,
      readMayRecover: () => false,
      log: options.log,
      platform: options.platform,
    });
  }

  const readTyped: DaemonConfigReadService['readTyped'] = async () => {
    const read = await preferences.repository.readAuthority();
    return {
      preferences: {
        ...DEFAULT_PREFERENCES,
        ...DESKTOP_PREFERENCES_CODEC.normalize(read.preferences, 'persisted'),
      },
      authority: read.authority,
    };
  };

  const readNamespace = async (params: {
    readonly namespace: string;
    readonly scope?: Record<string, unknown>;
  }): Promise<ConfigGetResult> => {
    if (stopped) throw configReadsStopped(true);
    let lastServed:
      | Awaited<ReturnType<DaemonPreferences['repository']['readServed']>>
      | undefined;
    return readConfigNamespaceDocument(
      {
        readPreferences: async () => {
          lastServed = await preferences.repository.readServed('persisted');
          return DESKTOP_PREFERENCES_CODEC.normalize(
            lastServed.preferences,
            'runtime',
          );
        },
        preferencesLoadFailed: () =>
          Promise.resolve(
            // Called only after `readPreferences()` sets `lastServed`.
            // In read-only legacy mode (`ownsDocumentQueries`), nothing calls
            // `acknowledgeLoadError()` on this repository; Electron main checks
            // its own load-error / recovery latch before routing and stays in
            // process when set. Here we only fail on a live `pending` read.
            // Once CAN-8422 passes `existingPreferences`, the daemon owns the
            // load-error lifecycle and checks both `peekLoadError()` and
            // `isRecoveryLatched()`.
            ownsDocumentQueries
              ? lastServed?.outcome === 'pending'
              : lastServed?.outcome === 'pending' ||
                  preferences.repository.peekLoadError() !== null ||
                  preferences.repository.isRecoveryLatched(),
          ),
        readAppAdvisorSettings: () =>
          readAppAdvisorConfigValue(options.dataRoot),
      },
      params,
    );
  };

  if (!ownsDocumentQueries) {
    const module = defineRuntimeModule({
      name: 'core.config.reads',
      plane: 'core',
      services: [
        {
          name: 'core.config.reads',
          plane: 'core',
          stop: {
            3: (): void => {
              stopped = true;
            },
          },
        },
      ],
      definitions: {
        queries: CORE_CONFIG_QUERY_DEFINITIONS,
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'core.config.get': (params) => readNamespace(params),
        },
        instructions: {},
        streams: {},
      },
    });
    return { module, readTyped };
  }

  const documentHandlers = createCoreConfigDocumentHandlers({
    preferences,
    // Strictly read-only while `transitionOwner` is `legacy`: no writes are
    // registered here, so this commit-event epoch never emits commits.
    events: createConfigCommitEvents({ epoch: 'read-only' }),
  });

  const module = defineRuntimeModule({
    name: 'core.config.reads',
    plane: 'core',
    services: [
      {
        name: 'core.config.reads',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {
        ...CORE_CONFIG_QUERY_DEFINITIONS,
        ...CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.config.get': (params) => readNamespace(params),
        'core.config.document.get': (params, context) => {
          if (stopped) throw configReadsStopped();
          return documentHandlers.queries['core.config.document.get'](
            params,
            context,
          );
        },
        'core.config.legacyClientLocal.get': (params, context) => {
          if (stopped) throw configReadsStopped();
          return documentHandlers.queries['core.config.legacyClientLocal.get'](
            params,
            context,
          );
        },
      },
      instructions: {},
      streams: {},
    },
  });
  return { module, readTyped };
}

export function createDaemonConfigReadModule(
  options: DaemonConfigReadOptions,
): RuntimeModule {
  return createDaemonConfigReadService(options).module;
}
