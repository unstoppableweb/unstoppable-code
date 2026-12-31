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

export interface CoreConfigHost {
  readGit(): Promise<ConfigGitValue>;
  readPreferences(): Promise<PreferencesData>;
  preferencesLoadFailed(): Promise<boolean>;
  hasPendingPreferenceOutbox(): Promise<boolean>;
  isPreferencesDaemonOwned(): Promise<boolean>;
  savePreferences(
    patch: Partial<PreferencesData>,
    precondition: (latest: PreferencesData) => void,
  ): Promise<
    PreferencesData & { __managedDelegationRevocationIncomplete?: boolean }
  >;
  readAppAdvisorSettings(): Promise<ConfigAppAdvisorValue>;
  saveAppAdvisorSettings(
    patch: Partial<ConfigAppAdvisorValue>,
    precondition: (current: ConfigAppAdvisorValue) => void,
    expectedRevision?: number,
    idempotencyKey?: string,
  ): Promise<ConfigAppAdvisorValue>;
}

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

function offeredModel(model: string, setting: string): string {
  const facts = preferencesNormalizationEnvironment();
  const resolved = facts.resolveModelAlias(model);
  if (!facts.isNativePreferenceOption(resolved, true))
    throw invalid(
      `${model} isn't an available Claude, Codex or Ollama model for the ${setting}.`,
    );
  return resolved;
}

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

const MAIN_LIVE_MODEL_NAMESPACES: ReadonlySet<string> = new Set([
  'agent',
  'memory',
]);

function isLocalAgentActionCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.interfaceKind === 'mcp' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    caller.clientInstanceId.startsWith('agent-action:') &&
    remoteBridgeOfCaller(caller) === null
  );
}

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

const DAEMON_UPDATE_CATCH_UP_ATTEMPTS = 40;
const DAEMON_UPDATE_CATCH_UP_INTERVAL_MS = 25;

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
      if (
        local.revision === committed.revision ||
        local.revision !== readRevision
      )
        return;
    } catch {
      return;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, DAEMON_UPDATE_CATCH_UP_INTERVAL_MS),
    );
  }
}

export type DaemonConfigUpdate = (
  params: ConfigUpdateParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<ConfigDocument>,
) => Promise<ConfigDocument>;

export interface CoreConfigAdapterOptions {
  readonly daemonRoute?: DaemonConfigUpdate | null;
  readonly routeToDaemon?: boolean;
}

const updateInDaemon: DaemonConfigUpdate = (params, context, inProcess) =>
  import('./daemon-config-update-route').then(
    ({ updateConfigNamespaceInDaemon }) =>
      updateConfigNamespaceInDaemon(params, context, inProcess),
  );

export function createCoreConfigAdapter(
  overrides: Partial<CoreConfigHost> = {},
  options: CoreConfigAdapterOptions = {},
): DesktopDomainAdapter {
  const host: CoreConfigHost = { ...desktopConfigHost, ...overrides };
  const routeToDaemon =
    options.routeToDaemon ?? Object.keys(overrides).length === 0;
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
        if (
          isConfigReadOnlyPreferenceNamespace(params.namespace) &&
          !(await host.isPreferencesDaemonOwned()) &&
          (await host.preferencesLoadFailed())
        ) {
          return inProcess();
        }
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
