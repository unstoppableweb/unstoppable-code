import { BrowserWindow } from 'electron';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { catalogContentRevision } from '@canopy/core-runtime/node/catalog';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import { StorageRowOwnerError } from '@canopy/core-runtime/node/pipeline/store';
import {
  configInvalidArgumentError,
  configNamespaceDocument,
  isConfigReadOnlyPreferenceNamespace,
  projectConfigGitNamespace,
  projectConfigPreferenceNamespace,
  readConfigNamespaceDocument,
} from '@canopy/core-runtime/node/preferences';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CONFIG_GIT_NAMESPACE,
  ConfigAppAdvisorValueSchema,
  ConfigGitValueSchema,
  type CanopyCallerDescriptor,
  type ConfigAppAdvisorValue,
  type ConfigGetResult,
  type ConfigGitValue,
  type ConfigUpdateParams,
} from '@canopy/protocol/canopy-core';
import { MAX_MANAGED_DELEGATION_DEPTH } from '@canopy/protocol/delegation/discovery';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import {
  getModelPreferenceThinkingLevels,
  thinkingLevelForChosenModel,
} from '@canopy/desktop-shared/lib/model-thinking-preference';
import { CLAUDE_MAX_TURNS_MAX } from '@canopy/desktop-shared/constants/preferences';
import {
  IPC_CHANNELS,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import { preferencesNormalizationEnvironment } from '@canopy/desktop-shared/node/preferences/normalization-environment';
import {
  readConfigNamespaceInDaemon,
  readConfigNamespaceInDaemonFailClosed,
} from './daemon-config-read-route';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import type { DesktopDomainAdapter } from './desktop-runtime';
import {
  DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID,
  DESKTOP_MAIN_WINDOW_PREFERENCES_CLIENT_INSTANCE_ID,
  LOCAL_DESKTOP_AUTHORITY_ID,
} from './desktop-runtime-identity';

/** The stores behind `core.config.*`, one per served namespace; tests inject them. */
export interface CoreConfigHost {
  readGit(): Promise<ConfigGitValue>;
  readPreferences(): Promise<PreferencesData>;
  /**
   * Whether the last preferences read served defaults or a recovered copy
   * because the stored file could not be read. Checked after a read, which is
   * what records the failure.
   */
  preferencesLoadFailed(): Promise<boolean>;
  /**
   * Whether Electron main holds queued preference saves in its outbox that
   * have not yet drained to the daemon. While true, preference-backed reads
   * stay on main's effective outbox overlay.
   */
  hasPendingPreferenceOutbox(): Promise<boolean>;
  /**
   * Whether the daemon owns the preferences document (and therefore its
   * authoritative loadError and recovery latch).
   */
  isPreferencesDaemonOwned(): Promise<boolean>;
  /**
   * The window's preferences save. `precondition` runs inside its commit with
   * the stored preferences, projected as reads see them, and throws to refuse
   * the patch before anything is written.
   */
  savePreferences(
    patch: Partial<PreferencesData>,
    precondition: (latest: PreferencesData) => void,
  ): Promise<
    PreferencesData & { __managedDelegationRevocationIncomplete?: boolean }
  >;
  readAppAdvisorSettings(): Promise<ConfigAppAdvisorValue>;
  /** Saves under the settings lock; `precondition` or `expectedRevision` guards it. */
  saveAppAdvisorSettings(
    patch: Partial<ConfigAppAdvisorValue>,
    precondition: (current: ConfigAppAdvisorValue) => void,
    expectedRevision?: number,
    idempotencyKey?: string,
  ): Promise<ConfigAppAdvisorValue>;
}

/** The `git` namespace over Electron main's preferences and the GitHub CLI login. */
export function projectGitPreferences(
  preferences: PreferencesData,
  githubUsername: () => Promise<string | null>,
): Promise<ConfigGitValue> {
  return projectConfigGitNamespace(preferences, githubUsername);
}

const appAdvisorValue = (settings: {
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
}): ConfigAppAdvisorValue => ({
  archiveRetentionDays: settings.archiveRetentionDays ?? null,
  autoArchiveDays: settings.autoArchiveDays ?? null,
});

const desktopConfigHost: CoreConfigHost = {
  readGit: async () => {
    const { readPreferencesFile } = await import('../lib/preferences-store');
    return projectGitPreferences(
      await readPreferencesFile(),
      async () =>
        (await (await import('../lib/github-auth')).checkGitHubCliStatus())
          .username ?? null,
    );
  },
  readPreferences: async () =>
    (await import('../lib/preferences-store')).readPreferencesFile(),
  // The load error clears once the app shell acknowledges it; a failed
  // recovery stays latched until restart and reads still serve defaults.
  preferencesLoadFailed: async () => {
    const store = await import('../lib/preferences-store');
    return (
      store.peekPreferencesLoadError() !== null ||
      store.arePreferencesUnconfirmed()
    );
  },
  hasPendingPreferenceOutbox: async () =>
    (await import('../lib/preferences-store')).hasPendingPreferenceOutbox(),
  isPreferencesDaemonOwned: async () =>
    (await import('../lib/preferences-store')).isPreferencesDaemonOwned(),
  savePreferences: async (patch, precondition) => {
    const [{ savePreferencesPatch }, { projectPreferencesForRuntime }] =
      await Promise.all([
        import('../ipc/preferences'),
        import('../lib/preferences-store'),
      ]);
    return savePreferencesPatch(patch, undefined, (latest) =>
      precondition(projectPreferencesForRuntime(latest)),
    );
  },
  readAppAdvisorSettings: async () =>
    appAdvisorValue(
      await (
        await import('../lib/app-advisor-workspace')
      ).readAppAdvisorWorkspaceSettings(),
    ),
  saveAppAdvisorSettings: async (
    patch,
    _precondition,
    expectedRevision,
    idempotencyKey,
  ) => {
    const [
      { saveAppAdvisorWorkspaceSettings },
      { AppAdvisorSettingsRevisionConflictError },
      { sendToWindow },
    ] = await Promise.all([
      import('../lib/app-advisor-workspace'),
      import('../lib/daemon-app-advisor-route'),
      import('../lib/window-send'),
    ]);
    const saved = await saveAppAdvisorWorkspaceSettings(
      patch,
      expectedRevision === undefined && idempotencyKey === undefined
        ? undefined
        : {
            ...(expectedRevision !== undefined
              ? { expectedConfigRevision: expectedRevision }
              : {}),
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          },
    ).catch((error: unknown) => {
      if (error instanceof AppAdvisorSettingsRevisionConflictError) {
        throw new StaleNamespaceError();
      }
      throw error;
    });
    // Both windows hear it, as after the settings modal's save.
    for (const window of BrowserWindow.getAllWindows())
      sendToWindow(window, IPC_CHANNELS.appAdvisorSettingsChanged, saved);
    return appAdvisorValue(saved);
  },
};

const invalid = configInvalidArgumentError;

const revisionConflict = (namespace: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: `The ${namespace} settings changed since they were read. Read them again first.`,
    code: 'core.config.revisionConflict',
    retry: { kind: 'after_refresh', resource: 'core.config.get' },
  });

const ownedElsewhere = (error: StorageRowOwnerError): CanopyOperationError =>
  new CanopyOperationError(
    {
      kind: 'capability_unavailable',
      message: error.message,
      retry: { kind: 'never' },
    },
    error,
  );

type ConfigValue = ConfigGetResult['value'];

/** A model the Settings row offers, by id or alias; refused otherwise. */
function offeredModel(model: string, setting: string): string {
  const facts = preferencesNormalizationEnvironment();
  const resolved = facts.resolveModelAlias(model);
  if (!facts.isNativePreferenceOption(resolved, true))
    throw invalid(
      `${model} isn't an available Claude, Codex or Ollama model for the ${setting}.`,
    );
  return resolved;
}

/** The preferences a patch writes, checked as Settings checks them. */
function preferencePatch(
  params: Exclude<ConfigUpdateParams, { namespace: 'appAdvisor' }>,
  current: PreferencesData,
): Partial<PreferencesData> {
  switch (params.namespace) {
    case 'agent': {
      const { patch } = params;
      if (
        patch.claudeMaxTurns !== undefined &&
        patch.claudeMaxTurns !== null &&
        patch.claudeMaxTurns > CLAUDE_MAX_TURNS_MAX
      )
        throw invalid(`claudeMaxTurns is at most ${CLAUDE_MAX_TURNS_MAX}.`);
      if (
        patch.managedDelegationMaxDepth !== undefined &&
        patch.managedDelegationMaxDepth > MAX_MANAGED_DELEGATION_DEPTH
      )
        throw invalid(
          `managedDelegationMaxDepth is at most ${MAX_MANAGED_DELEGATION_DEPTH}.`,
        );
      const handoffModel =
        patch.handoffSummaryModel === undefined
          ? undefined
          : offeredModel(patch.handoffSummaryModel, 'conversation handoff');
      return {
        ...(patch.claudeMaxTurns !== undefined
          ? { claudeMaxTurns: patch.claudeMaxTurns }
          : {}),
        ...(handoffModel !== undefined
          ? { handoffSummaryModel: handoffModel }
          : {}),
        ...(patch.handoffSummaryThinkingLevel !== undefined
          ? { handoffSummaryThinkingLevel: patch.handoffSummaryThinkingLevel }
          : {}),
        ...(patch.managedDelegationMode !== undefined
          ? { managedDelegationMode: patch.managedDelegationMode }
          : {}),
        ...(patch.managedDelegationMaxDepth !== undefined
          ? { managedDelegationMaxDepth: patch.managedDelegationMaxDepth }
          : {}),
      };
    }
    case 'memory': {
      const { patch } = params;
      const model =
        patch.model === undefined
          ? undefined
          : offeredModel(patch.model, 'memory model');
      const modelForLevel = model ?? current.localMemoryModel;
      let thinkingLevel = patch.thinkingLevel;
      if (thinkingLevel !== undefined) {
        const supported = getModelPreferenceThinkingLevels(modelForLevel);
        if (!supported.includes(thinkingLevel))
          throw invalid(
            supported.length === 0
              ? `${modelForLevel} has no thinking levels, so leave thinkingLevel out.`
              : `${modelForLevel} supports these thinking levels: ${supported.join(', ')}.`,
          );
      } else if (model !== undefined) {
        // As the Memory model row does on a model change.
        thinkingLevel = thinkingLevelForChosenModel(
          model,
          current.localMemoryThinkingLevel,
        );
      }
      return {
        ...(patch.enabled !== undefined
          ? {
              localMemoryEnabled: patch.enabled,
              localMemoryEnabledSetByUser: true,
            }
          : {}),
        ...(model !== undefined
          ? { localMemoryModel: model, localMemoryModelSetByUser: true }
          : {}),
        ...(thinkingLevel !== undefined
          ? { localMemoryThinkingLevel: thinkingLevel }
          : {}),
      };
    }
    case 'ledger':
      return params.patch.agentRecordingEnabled === undefined
        ? {}
        : { ledgerAgentRecordingEnabled: params.patch.agentRecordingEnabled };
    case 'profile': {
      const { patch } = params;
      if (patch.roleDetail !== undefined && patch.role === undefined)
        throw invalid('Set roleDetail together with the role it describes.');
      // The detail belongs to `other` only, as in Settings and onboarding:
      // another role clears it; an omitted detail keeps the stored text.
      const detail: Partial<PreferencesData> =
        patch.role === undefined
          ? {}
          : patch.role !== 'other'
            ? { profileRoleDetail: '' }
            : patch.roleDetail === undefined
              ? {}
              : { profileRoleDetail: patch.roleDetail };
      return {
        ...(patch.role !== undefined
          ? { profileRole: patch.role, profileRoles: [patch.role] }
          : {}),
        ...detail,
        ...(patch.skillSuggestionsEnabled !== undefined
          ? { skillSuggestionsEnabled: patch.skillSuggestionsEnabled }
          : {}),
      };
    }
    case 'navigation':
      return params.patch.mode === undefined
        ? {}
        : { navigationMode: params.patch.mode };
    case 'accountProxy': {
      const { patch } = params;
      return {
        ...(patch.routeClaude !== undefined
          ? { accountProxyRouteClaude: patch.routeClaude }
          : {}),
        ...(patch.routeCodex !== undefined
          ? { accountProxyRouteCodex: patch.routeCodex }
          : {}),
        ...(patch.keepChatOnOneAccount !== undefined
          ? { accountProxyKeepChatOnOneAccount: patch.keepChatOnOneAccount }
          : {}),
      };
    }
  }
}

/** Thrown inside a commit when the stored namespace no longer has the read revision. */
class StaleNamespaceError extends Error {}

type ConfigDocument = ConfigGetResult;

const reused = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });

async function readNamespace(
  host: CoreConfigHost,
  params: {
    readonly namespace: string;
    readonly scope?: Record<string, unknown>;
  },
): Promise<ConfigDocument> {
  if (
    params.scope &&
    Object.values(params.scope).some((value) => value !== undefined)
  )
    throw invalid('Desktop settings have no scope here.');
  if (params.namespace === CONFIG_GIT_NAMESPACE)
    return configNamespaceDocument(
      params.namespace,
      ConfigGitValueSchema.parse(await host.readGit()),
    );
  return readConfigNamespaceDocument(host, params);
}

/**
 * Namespaces whose runtime projection depends on Electron main's live model
 * registry (Ollama, Cursor, gateway models, sign-in state). While
 * `core.config.update` still compares `expectedRevision` in Electron main
 * against main's live projection, reading these from the pin-based daemon can
 * produce a `core.config.revisionConflict` mismatch. Keep them in process until
 * writes and live model-registry facts move to the daemon.
 */
const MAIN_LIVE_MODEL_NAMESPACES: ReadonlySet<string> = new Set([
  'agent',
  'memory',
]);

/**
 * The local App Advisor settings actions (`advisor-settings-actions-host.ts`):
 * the local desktop user acting through an agent action, with no Remote
 * Control bridge. Other agent-action hosts share this shape, so routes gate on
 * the namespace too.
 */
function isLocalAgentActionCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.interfaceKind === 'mcp' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    caller.clientInstanceId.startsWith('agent-action:') &&
    remoteBridgeOfCaller(caller) === null
  );
}

/** Main's own preferences reader, under `clientInstanceId`. */
function isMainPreferencesCaller(
  caller: CanopyCallerDescriptor,
  clientInstanceId: string,
): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    remoteBridgeOfCaller(caller) === null &&
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId === clientInstanceId
  );
}

/**
 * The `ipc/preferences.ts` read-only namespace caller, main's own window and
 * relay callers, and local agent-action reads of a namespace whose updates
 * commit in the daemon, so the read revision and the update's
 * `expectedRevision` come from one authority.
 */
function isRoutableConfigCaller(
  caller: CanopyCallerDescriptor | undefined,
  namespace: string,
): boolean {
  if (caller === undefined) return false;
  if (
    isMainPreferencesCaller(caller, DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID)
  ) {
    return true;
  }
  if (isLocalAgentActionCaller(caller))
    return isDaemonRoutableConfigNamespace(namespace);
  return isFailClosedConfigCaller(caller);
}

/**
 * A caller only this computer's own windows reach (CAN-9913 PR 7.11n): their
 * window IPC and relay callers, and main's preferences reads for a window
 * that is not a Remote Control bridge. Its read fails closed on an outage.
 * Local agent-action callers (`interfaceKind: 'mcp'`) are never matched here;
 * they keep the in-process outage fallback (CAN-9905).
 */
function isFailClosedConfigCaller(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  if (caller === undefined) return false;
  return (
    isMainPreferencesCaller(
      caller,
      DESKTOP_MAIN_WINDOW_PREFERENCES_CLIENT_INSTANCE_ID,
    ) || isDaemonRoutableCaller(caller)
  );
}

async function updateNamespace(
  host: CoreConfigHost,
  params: ConfigUpdateParams,
  context?: CanopyHandlerContext,
): Promise<ConfigDocument> {
  const unchanged = (value: ConfigValue): void => {
    if (catalogContentRevision(value) !== params.expectedRevision)
      throw new StaleNamespaceError();
  };
  try {
    if (params.namespace === 'appAdvisor') {
      const { patch } = params;
      for (const [key, days] of Object.entries(patch))
        if (typeof days === 'number' && days > MAX_ARCHIVE_RETENTION_DAYS)
          throw invalid(`${key} is at most ${MAX_ARCHIVE_RETENTION_DAYS}.`);
      const outerKey = context?.metadata.idempotencyKey;
      const saved = await host.saveAppAdvisorSettings(
        patch,
        unchanged,
        params.expectedRevision,
        typeof outerKey === 'string' && outerKey.length > 0
          ? `core.config.update:${outerKey}`
          : undefined,
      );
      return configNamespaceDocument(
        params.namespace,
        ConfigAppAdvisorValueSchema.parse(saved),
      );
    }
    const { namespace } = params;
    const patch = preferencePatch(params, await host.readPreferences());
    const saved = await host.savePreferences(patch, (latest) =>
      unchanged(projectConfigPreferenceNamespace(namespace, latest)),
    );
    const document = configNamespaceDocument(
      namespace,
      projectConfigPreferenceNamespace(namespace, saved),
    );
    return namespace === 'agent' &&
      saved.__managedDelegationRevocationIncomplete === true
      ? { ...document, managedDelegationRevocationIncomplete: true }
      : document;
  } catch (error) {
    if (error instanceof StaleNamespaceError)
      throw revisionConflict(params.namespace);
    if (error instanceof StorageRowOwnerError) throw ownedElsewhere(error);
    throw error;
  }
}

/**
 * Whether a `core.config.update` call can run directly in the daemon:
 * - `appAdvisor` writes `app-advisor/settings.json` under Electron main's lock;
 * - `agent` and `memory` values carry model and thinking-level fields that
 *   Electron main normalizes with its live model registry (Ollama discovery,
 *   feature-flagged models, per-model levels). The daemon's static pins can
 *   project them differently, so even an update that leaves those fields
 *   alone could meet a revision the daemon never matches. Both namespaces,
 *   with `agent.managedDelegationMode`'s live delegate revocation, stay here
 *   until the daemon discovers models itself (CAN-6995).
 * `ledger`, `profile`, `navigation` and `accountProxy` updates go directly to
 * `core.config.update` on the daemon for every caller main admits, and fail
 * closed on an outage (CAN-9913 L7 S5).
 */
export function isDaemonRoutableConfigUpdate(
  params: ConfigUpdateParams,
): boolean {
  return isDaemonRoutableConfigNamespace(params.namespace);
}

function isDaemonRoutableConfigNamespace(namespace: string): boolean {
  switch (namespace) {
    case 'ledger':
    case 'profile':
    case 'navigation':
    case 'accountProxy':
      return true;
    default:
      return false;
  }
}

/** How long a daemon update waits for Electron main's preferences cache to apply it. */
const DAEMON_UPDATE_CATCH_UP_ATTEMPTS = 40;
const DAEMON_UPDATE_CATCH_UP_INTERVAL_MS = 25;

/**
 * Waits, bounded, until this process no longer reads the namespace at the
 * revision the caller read, normally because it reads the one the daemon
 * committed. Electron main applies the daemon's commit from its
 * `core.config.committed` event, so without this a `core.config.get` served
 * in process right after the update could still read the previous revision.
 */
async function awaitLocalCatchUp(
  host: CoreConfigHost,
  committed: ConfigDocument,
  readRevision: number,
): Promise<void> {
  for (let attempt = 0; attempt < DAEMON_UPDATE_CATCH_UP_ATTEMPTS; attempt++) {
    try {
      const local = await readNamespace(host, {
        namespace: committed.namespace,
      });
      // Caught up, or moved past the revision the caller read (a later
      // commit landed first): either way the previous value is gone.
      if (
        local.revision === committed.revision ||
        local.revision !== readRevision
      )
        return;
    } catch {
      // The update's own answer stands; the local read is best effort.
      return;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, DAEMON_UPDATE_CATCH_UP_INTERVAL_MS),
    );
  }
}

/** Sends one update to the daemon, or answers it with `inProcess`. */
export type DaemonConfigUpdate = (
  params: ConfigUpdateParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<ConfigDocument>,
) => Promise<ConfigDocument>;

export interface CoreConfigAdapterOptions {
  /**
   * The daemon route for eligible updates; `null` keeps every update in
   * process. Defaults to the daemon route, or to `null` when a test replaces
   * stores.
   */
  readonly daemonRoute?: DaemonConfigUpdate | null;
  /** Whether routable local desktop reads go to the core daemon. */
  readonly routeToDaemon?: boolean;
}

const updateInDaemon: DaemonConfigUpdate = (params, context, inProcess) =>
  import('./daemon-config-update-route').then(
    ({ updateConfigNamespaceInDaemon }) =>
      updateConfigNamespaceInDaemon(params, context, inProcess),
  );

/**
 * `core.config.get` and `core.config.update` on the desktop dispatcher, global
 * scope only: the read-only `git` namespace (CAN-5992), the read-only
 * `onboardingTips` and `suggestions` namespaces (CAN-7434), and the writable
 * namespaces (CAN-6004). On macOS, Linux, and Windows, routable local desktop
 * reads go to the core daemon via `daemon-config-read-route.ts` unless a test
 * injects `overrides` or the namespace depends on main's live model registry
 * (`agent`, `memory`); local agent-action reads (App Advisor) route only for
 * the namespaces whose updates commit in the daemon. An update names the revision it read and is checked
 * against the stored settings inside the commit that writes them. Eligible
 * preference updates from every caller main admits route to
 * `core.config.update` on the core daemon (macOS, Linux, and Windows when main
 * is the daemon's proven peer) unless a test injects `overrides`.
 */
export function createCoreConfigAdapter(
  overrides: Partial<CoreConfigHost> = {},
  options: CoreConfigAdapterOptions = {},
): DesktopDomainAdapter {
  // A test replaces the stores it exercises; the rest stay the desktop's.
  const host: CoreConfigHost = { ...desktopConfigHost, ...overrides };
  const routeToDaemon =
    options.routeToDaemon ?? Object.keys(overrides).length === 0;
  // Stores a test replaced are not the daemon's, so their updates stay here
  // unless the test injects a route of its own.
  const daemonRoute =
    options.daemonRoute === undefined
      ? Object.keys(overrides).length === 0
        ? updateInDaemon
        : null
      : options.daemonRoute;
  const isFinalError = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'conflict' ||
      error.payload.kind === 'invalid_argument' ||
      error.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE);
  const updates = new KeyedOutcomes<ConfigDocument>({
    reusedError: reused,
    forget: (error: unknown): boolean => !isFinalError(error),
  });
  return {
    queries: {
      'core.config.get': async (params, context) => {
        const inProcess = (): Promise<ConfigDocument> =>
          readNamespace(host, params);
        if (
          !routeToDaemon ||
          MAIN_LIVE_MODEL_NAMESPACES.has(params.namespace) ||
          !isRoutableConfigCaller(context?.caller, params.namespace)
        ) {
          return inProcess();
        }
        // While main owns preferences, main holds the load-error / recovery
        // latch; keep onboardingTips/suggestions in process if latched so
        // dismissed items never reappear from a recovered file. Under
        // daemon-owned preferences, the daemon enforces loadError and recovery
        // latching on `core.config.get`, whereas main's
        // `arePreferencesUnconfirmed()` starts true on cold start before
        // `readPreferencesFile()` runs.
        if (
          isConfigReadOnlyPreferenceNamespace(params.namespace) &&
          !(await host.isPreferencesDaemonOwned()) &&
          (await host.preferencesLoadFailed())
        ) {
          return inProcess();
        }
        // When main holds queued preference saves in its outbox (for example
        // while daemon writes are deferred during activation), keep
        // preference-backed reads on main's outbox overlay so queued changes
        // never disappear until they drain.
        if (
          params.namespace !== 'appAdvisor' &&
          (await host.hasPendingPreferenceOutbox())
        ) {
          return inProcess();
        }
        return isFailClosedConfigCaller(context?.caller)
          ? readConfigNamespaceInDaemonFailClosed(params, inProcess)
          : readConfigNamespaceInDaemon(params, inProcess);
      },
    },
    instructions: {
      'core.config.update': (params, context) => {
        const inProcess = (): Promise<ConfigDocument> =>
          updates.run(
            context,
            {
              namespace: params.namespace,
              expectedRevision: params.expectedRevision,
              patch: params.patch,
            },
            () => updateNamespace(host, params, context),
          );
        if (daemonRoute === null || !isDaemonRoutableConfigUpdate(params))
          return inProcess();
        // Window IPC and local agent-action callers take this route as their
        // own; relay surfaces take it too (Ruling 15:41 Q3).
        // DEBT(CAN-9913 R1): interim main-forward on proven-peer session; remove when caller binds its own daemon identity
        // (Remote Control bridge, wire and main callers main already admits).
        return (async (): Promise<ConfigDocument> => {
          let servedInProcess = false;
          const committed = await daemonRoute(params, context, () => {
            servedInProcess = true;
            return inProcess();
          });
          if (!servedInProcess)
            await awaitLocalCatchUp(host, committed, params.expectedRevision);
          return committed;
        })();
      },
    },
  };
}
