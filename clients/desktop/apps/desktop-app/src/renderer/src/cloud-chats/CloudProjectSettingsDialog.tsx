import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import {
  CoreCoworkRequestError,
  readCloudProjectCatalog,
  readCloudProjectSandboxRoutes,
  readCloudProjectSettings,
  saveCloudProjectCoworkSettings,
  saveCloudProjectDefaultPlugins,
  saveCloudProjectInstructions,
  type CloudProjectCoworkEdit,
  type CloudProjectModelOption,
  type CloudProjectSandboxRoutes,
  type CloudProjectSettings,
  type CoreCoworkInvoker,
  type CoreCoworkProjectPatch,
  type CoreCoworkProjectSaved,
} from '@canopy/app-state/core-cowork';
import { DEFAULT_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import {
  parseEgressAllowedHosts,
  parseHostPortsInput,
} from '@canopy/protocol/canopy-core/core';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import {
  WorkspaceSettingsPending,
  WorkspaceSettingsDialog,
  WorkspaceSettingsFailure,
  type WorkspaceSettingsDangerCopy,
  type WorkspaceSettingsValues,
} from '@canopy/ui-shared';
import { ACTIVE_PLUGINS_SELECTION_COPY } from '@canopy/ui-shared/lib';
import {
  CloudProjectHostTab,
  CloudProjectNetworkTab,
  CloudProjectPluginsTab,
  countRemoteControlPluginSelections,
  RemoteControlPluginsPicker,
  type CloudProjectHostRoutes,
} from '@canopy/ui-app';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { webCoreLocalId } from '@/lib/chat-authority';
import { createRelayCoreCoworkInvoker } from './relay-invoker';
import { CLOUD_PROJECT_DANGER_COPY } from './cloud-sidebar-capabilities';
import type { CloudCoworkSidebarModel } from './useCloudCoworkSidebar';

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

const LOAD_FAILED = "Couldn't load project settings.";
const SAVE_FAILED = "Couldn't save the project. Try again.";
const OFFLINE = "Couldn't save the project: the cloud is unavailable.";
const OFFLINE_DETAILS = 'Your changes are kept. Save again once it reconnects.';
const CHANGED_ELSEWHERE =
  "These settings changed somewhere else, so this Save wasn't sent.";
const CHANGED_ELSEWHERE_DETAILS =
  'The Network and Host tabs now show what is stored. Check them and save again.';
const RELOAD_FAILED =
  "These settings changed somewhere else and couldn't be reloaded, so this Save wasn't sent.";
const RELOAD_FAILED_DETAILS =
  'Save again to retry the reload. Nothing is sent until the Network and Host tabs show what is stored.';
const SYNC_DETAILS =
  "Your changes were saved. Save again to retry what the cloud couldn't apply.";
const MODELS_FAILED = "Couldn't load models. Reopen settings to retry.";

function storedSelections(
  selections: RemoteControlChatTabPluginSelections,
): RemoteControlChatTabPluginSelections | null {
  return countRemoteControlPluginSelections(selections) > 0 ||
    (selections.unresolvedCapabilities?.length ?? 0) > 0
    ? selections
    : null;
}

const sameSelections = (
  left: RemoteControlChatTabPluginSelections | null,
  right: RemoteControlChatTabPluginSelections | null,
): boolean => JSON.stringify(left) === JSON.stringify(right);

const samePorts = (
  left: readonly number[],
  right: readonly number[],
): boolean =>
  left.length === right.length &&
  left.every((port, index) => port === right[index]);

const typedHosts = (text: string): string[] =>
  text
    .split(/[\n,]/)
    .map((host) => host.trim())
    .filter(Boolean);

const isRevisionConflict = (error: unknown): boolean =>
  error instanceof CoreCoworkRequestError && error.payload.kind === 'conflict';

function hostRoutesOf(
  read: CloudProjectSandboxRoutes | null,
  failed: boolean,
): CloudProjectHostRoutes {
  if (failed || (read !== null && read.warnings.length > 0))
    return { state: 'unavailable' };
  if (read === null) return { state: 'checking' };
  return {
    state: 'ready',
    routes: read.routes,
    expiresAtMs: read.expiresAtMs,
  };
}

function detailsOf(error: unknown): string | undefined {
  if (error instanceof CoreCoworkRequestError) return error.payload.message;
  return error instanceof Error ? error.message : undefined;
}

const SAVE_REFUSED_DETAILS = 'The cloud refused the save.';

function detailsWithout(
  error: unknown,
  sent: readonly string[],
): string | undefined {
  const details = detailsOf(error);
  if (details === undefined || !sent.some((value) => details.includes(value)))
    return details;
  if (!(error instanceof CoreCoworkRequestError)) return SAVE_REFUSED_DETAILS;
  const { kind, code } = error.payload;
  return `${SAVE_REFUSED_DETAILS} (${code === undefined ? kind : `${kind}, ${code}`})`;
}

export interface CloudProjectSettingsDialogProps {
  readonly projectId: string;
  readonly name: string;
  readonly color: string | undefined;
  readonly initialTab?: string;
  readonly dangerCopy: WorkspaceSettingsDangerCopy;
  readonly onUpdateProject: (
    patch: CoreCoworkProjectPatch,
    options: { readonly expectedRevision?: number },
  ) => Promise<CoreCoworkProjectSaved>;
  readonly onDelete?: () => Promise<void>;
  readonly onClose: () => void;
  readonly available?: boolean;
  readonly invoker?: CoreCoworkInvoker;
}

export function CloudProjectSettingsDialog({
  projectId,
  name,
  color,
  initialTab,
  dangerCopy,
  onUpdateProject,
  onDelete,
  onClose,
  available = true,
  invoker: givenInvoker,
}: CloudProjectSettingsDialogProps): JSX.Element {
  const workspaceId = webCoreLocalId(projectId) ?? projectId;
  const invoker = useMemo((): CoreCoworkInvoker | null => {
    if (givenInvoker !== undefined) return givenInvoker;
    if (typeof window === 'undefined' || !window.canopyCore) return null;
    return createRelayCoreCoworkInvoker(window.canopyCore);
  }, [givenInvoker]);
  const [settings, setSettings] = useState<CloudProjectSettings | null>(null);
  const [catalog, setCatalog] = useState<RemoteControlPluginCatalog | null>(
    null,
  );
  const [models, setModels] = useState<
    readonly CloudProjectModelOption[] | null
  >(null);
  const [pluginSelections, setPluginSelections] =
    useState<RemoteControlChatTabPluginSelections>(EMPTY_SELECTIONS);
  const [loadError, setLoadError] = useState<{
    readonly message: string;
    readonly details?: string;
  } | null>(null);
  const metadata = useRef({ name, color });
  const unsynced = useRef({
    plugins: false,
    project: false,
    instructions: false,
  });
  const unsyncedCowork = useRef<CloudProjectCoworkEdit | null>(null);
  const egressHostsId = useId();
  const hostPortsId = useId();
  const [egressHostsText, setEgressHostsText] = useState('');
  const [hostModeEnabled, setHostModeEnabled] = useState(false);
  const [hostPortsText, setHostPortsText] = useState('');
  const needsReload = useRef(false);
  const projectRevision = useRef<number | undefined>(undefined);
  const [sandboxRoutes, setSandboxRoutes] =
    useState<CloudProjectSandboxRoutes | null>(null);
  const [sandboxRoutesFailed, setSandboxRoutesFailed] = useState(false);
  const [sandboxRoutesReads, setSandboxRoutesReads] = useState(0);
  useEffect(() => {
    metadata.current = { name, color };
  }, [name, color]);

  useEffect(() => {
    let current = true;
    if (invoker === null) {
      setLoadError({ message: LOAD_FAILED });
      return undefined;
    }
    void readCloudProjectSettings(invoker, workspaceId).then(
      async (read): Promise<void> => {
        const options = await readCloudProjectCatalog(
          invoker,
          workspaceId,
          read.defaultPluginSelections,
        ).catch((error: unknown): null => {
          reportClientAppError(error);
          return null;
        });
        if (!current) return;
        projectRevision.current = read.revision;
        setSettings(read);
        setCatalog(options?.plugins ?? null);
        setModels(options?.models ?? null);
        setPluginSelections(read.defaultPluginSelections ?? EMPTY_SELECTIONS);
        setEgressHostsText(read.egressAllowedHosts.join('\n'));
        setHostModeEnabled(read.hostModeEnabled);
        setHostPortsText(read.hostPorts.join(', '));
      },
      (error: unknown): void => {
        if (current)
          setLoadError({ message: LOAD_FAILED, details: detailsOf(error) });
      },
    );
    return (): void => {
      current = false;
    };
  }, [invoker, workspaceId]);

  const settingsLoaded = settings !== null;
  useEffect(() => {
    if (!settingsLoaded || invoker === null) return undefined;
    let current = true;
    void readCloudProjectSandboxRoutes(invoker, workspaceId).then(
      (read): void => {
        if (!current) return;
        setSandboxRoutes(read);
        setSandboxRoutesFailed(false);
      },
      (): void => {
        if (current) setSandboxRoutesFailed(true);
      },
    );
    return (): void => {
      current = false;
    };
  }, [invoker, workspaceId, settingsLoaded, sandboxRoutesReads]);

  if (settings === null || invoker === null) {
    return (
      <WorkspaceSettingsPending
        onClose={onClose}
        dataTestId="cloud-project-settings-dialog"
        name={name}
        error={loadError}
      />
    );
  }

  const refreshPluginDefaults = async (): Promise<void> => {
    try {
      const read = await readCloudProjectSettings(invoker, workspaceId);
      setSettings((stored) =>
        stored === null
          ? stored
          : {
              ...stored,
              defaultPluginSelections: read.defaultPluginSelections,
              defaultPluginSelectionsRevision:
                read.defaultPluginSelectionsRevision,
              unavailable: read.unavailable,
            },
      );
    } catch (error) {
      reportClientAppError(error);
    }
  };

  const hostPortsParse = parseHostPortsInput(hostPortsText);
  const hostPortsError =
    hostModeEnabled && !hostPortsParse.ok ? hostPortsParse.error : null;

  const projectPatch = (
    values: WorkspaceSettingsValues,
    retrySync: boolean,
  ): CoreCoworkProjectPatch => {
    const egress = parseEgressAllowedHosts(typedHosts(egressHostsText));
    if (!egress.ok) throw new WorkspaceSettingsFailure(egress.error);
    const patch: {
      name?: string;
      color?: string;
      hostModeEnabled?: boolean;
      hostPorts?: number[];
      egressAllowedHosts?: string[];
    } = {};
    if (values.name !== metadata.current.name) patch.name = values.name;
    if (values.color !== undefined && values.color !== metadata.current.color)
      patch.color = values.color;
    if (
      JSON.stringify(egress.hosts) !==
      JSON.stringify(settings.egressAllowedHosts)
    )
      patch.egressAllowedHosts = egress.hosts;
    if (hostModeEnabled !== settings.hostModeEnabled || retrySync)
      patch.hostModeEnabled = hostModeEnabled;
    if (hostModeEnabled) {
      if (!hostPortsParse.ok)
        throw new WorkspaceSettingsFailure(hostPortsParse.error);
      if (
        retrySync ||
        !settings.hostModeEnabled ||
        !samePorts(hostPortsParse.ports, settings.hostPorts)
      )
        patch.hostPorts = hostPortsParse.ports;
    }
    return patch;
  };

  const coworkEdit = (
    values: WorkspaceSettingsValues,
  ): CloudProjectCoworkEdit => {
    const description = (values.description ?? '').trim();
    const retention =
      settings.deletionRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
    return {
      ...unsyncedCowork.current,
      ...(description === settings.description ? {} : { description }),
      ...(values.defaultModelDefinitionId === undefined ||
      values.defaultModelDefinitionId === settings.defaultModelDefinitionId
        ? {}
        : { defaultModel: values.defaultModelDefinitionId }),
      ...(values.deletionRetentionDays === undefined ||
      values.deletionRetentionDays === retention
        ? {}
        : { deletionRetentionDays: values.deletionRetentionDays }),
    };
  };

  const reloadSandboxSettings = async (): Promise<boolean> => {
    try {
      const read = await readCloudProjectSettings(invoker, workspaceId);
      projectRevision.current = read.revision;
      setSettings((stored) =>
        stored === null
          ? stored
          : {
              ...stored,
              hostModeEnabled: read.hostModeEnabled,
              hostPorts: read.hostPorts,
              egressAllowedHosts: read.egressAllowedHosts,
            },
      );
      setEgressHostsText(read.egressAllowedHosts.join('\n'));
      setHostModeEnabled(read.hostModeEnabled);
      setHostPortsText(read.hostPorts.join(', '));
      setSandboxRoutes(null);
      setSandboxRoutesFailed(false);
      setSandboxRoutesReads((count) => count + 1);
      needsReload.current = false;
      return true;
    } catch (error) {
      needsReload.current = true;
      reportClientAppError(error);
      return false;
    }
  };

  const staleFailure = (reloaded: boolean): WorkspaceSettingsFailure =>
    reloaded
      ? new WorkspaceSettingsFailure(
          CHANGED_ELSEWHERE,
          CHANGED_ELSEWHERE_DETAILS,
        )
      : new WorkspaceSettingsFailure(RELOAD_FAILED, RELOAD_FAILED_DETAILS);

  const save = async (values: WorkspaceSettingsValues): Promise<void> => {
    if (!available)
      throw new WorkspaceSettingsFailure(OFFLINE, OFFLINE_DETAILS);
    if (needsReload.current) throw staleFailure(await reloadSandboxSettings());
    const warnings: string[] = [];
    const patch = projectPatch(values, unsynced.current.project);
    const cowork = coworkEdit(values);
    const sent = [cowork.description, cowork.defaultModel].filter(
      (value): value is string => typeof value === 'string' && value !== '',
    );
    const step = async <T,>(run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        throw new WorkspaceSettingsFailure(
          SAVE_FAILED,
          detailsWithout(error, sent),
        );
      }
    };
    if (Object.keys(cowork).length > 0) {
      let answered: readonly string[];
      try {
        answered = await saveCloudProjectCoworkSettings(
          invoker,
          workspaceId,
          cowork,
          projectRevision.current,
        );
      } catch (error) {
        if (!isRevisionConflict(error))
          throw new WorkspaceSettingsFailure(
            SAVE_FAILED,
            detailsWithout(error, sent),
          );
        throw staleFailure(await reloadSandboxSettings());
      }
      unsyncedCowork.current = answered.length > 0 ? cowork : null;
      warnings.push(...answered);
      setSettings((stored) =>
        stored === null
          ? stored
          : {
              ...stored,
              ...(cowork.description === undefined
                ? {}
                : { description: cowork.description }),
              ...(cowork.defaultModel === undefined
                ? {}
                : { defaultModelDefinitionId: cowork.defaultModel }),
              ...(cowork.deletionRetentionDays === undefined
                ? {}
                : { deletionRetentionDays: cowork.deletionRetentionDays }),
            },
      );
    }
    const selections = storedSelections(pluginSelections);
    if (
      unsynced.current.plugins ||
      !sameSelections(selections, settings.defaultPluginSelections)
    ) {
      try {
        const answered = await saveCloudProjectDefaultPlugins(
          invoker,
          workspaceId,
          selections,
          settings.defaultPluginSelectionsRevision,
        );
        unsynced.current.plugins = answered.length > 0;
        warnings.push(...answered);
      } catch (error) {
        await refreshPluginDefaults();
        throw new WorkspaceSettingsFailure(
          SAVE_FAILED,
          detailsWithout(error, sent),
        );
      }
      setSettings((stored) =>
        stored === null
          ? stored
          : {
              ...stored,
              defaultPluginSelections: selections,
              defaultPluginSelectionsRevision: undefined,
            },
      );
    }
    if (Object.keys(patch).length > 0) {
      const sentRevision = projectRevision.current;
      let saved: CoreCoworkProjectSaved;
      try {
        saved = await onUpdateProject(
          patch,
          projectRevision.current === undefined
            ? {}
            : { expectedRevision: projectRevision.current },
        );
      } catch (error) {
        if (!isRevisionConflict(error))
          throw new WorkspaceSettingsFailure(
            SAVE_FAILED,
            detailsWithout(error, sent),
          );
        throw staleFailure(await reloadSandboxSettings());
      }
      const answered = saved.warnings;
      unsynced.current.project = answered.length > 0;
      warnings.push(...answered);
      if (patch.name !== undefined || patch.color !== undefined)
        metadata.current = {
          name: patch.name ?? metadata.current.name,
          color: patch.color ?? metadata.current.color,
        };
      setSettings((stored) =>
        stored === null
          ? stored
          : {
              ...stored,
              ...(patch.hostModeEnabled === undefined
                ? {}
                : { hostModeEnabled: patch.hostModeEnabled }),
              ...(patch.hostPorts === undefined
                ? {}
                : { hostPorts: patch.hostPorts }),
              ...(patch.egressAllowedHosts === undefined
                ? {}
                : { egressAllowedHosts: patch.egressAllowedHosts }),
            },
      );
      if (
        patch.hostModeEnabled !== undefined ||
        patch.hostPorts !== undefined
      ) {
        setSandboxRoutes(null);
        setSandboxRoutesFailed(false);
        setSandboxRoutesReads((count) => count + 1);
      }
      if (sentRevision !== undefined && saved.revision === sentRevision + 1)
        projectRevision.current = saved.revision;
      else await reloadSandboxSettings();
    }
    if (
      unsynced.current.instructions ||
      values.content !== settings.instructions
    ) {
      const answered = await step(() =>
        saveCloudProjectInstructions(invoker, workspaceId, values.content),
      );
      unsynced.current.instructions = answered.length > 0;
      warnings.push(...answered);
      setSettings((stored) =>
        stored === null ? stored : { ...stored, instructions: values.content },
      );
    }
    if (warnings.length > 0)
      throw new WorkspaceSettingsFailure(
        [...new Set(warnings)].join(' '),
        SYNC_DETAILS,
      );
  };

  return (
    <WorkspaceSettingsDialog
      workspaceName={name}
      projectIdentity={{ workspaceId: projectId, kind: 'cowork' }}
      modelOptions={models ?? []}
      {...(models === null ? { modelsError: MODELS_FAILED } : {})}
      initialValues={{
        name,
        description: settings.description,
        defaultModelDefinitionId: settings.defaultModelDefinitionId,
        deletionRetentionDays:
          settings.deletionRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
        ...(color === undefined ? {} : { color }),
        content: settings.instructions,
        scripts: {},
      }}
      {...(initialTab === undefined ? {} : { initialTab })}
      tabs={['details', 'claude-md', 'danger']}
      showDescription
      tabLabels={{ 'claude-md': 'Instructions' }}
      claudeMdCopy={{
        title: 'Instructions',
        description:
          'Extra instructions for agents in this project. Applies to new chats in this project.',
        placeholder: 'Add instructions for agents in this project',
      }}
      dangerCopy={dangerCopy}
      extraTabs={[
        {
          id: 'network',
          label: 'Network',
          content: (
            <CloudProjectNetworkTab
              fieldId={egressHostsId}
              value={egressHostsText}
              onChange={setEgressHostsText}
            />
          ),
        },
        {
          id: 'plugins',
          label: 'Plugins',
          content: (
            <CloudProjectPluginsTab>
              <RemoteControlPluginsPicker
                catalog={catalog}
                selections={pluginSelections}
                brandDisplayName="your cloud account"
                onChange={setPluginSelections}
                selectionCopy={ACTIVE_PLUGINS_SELECTION_COPY}
                unavailable={settings.unavailable}
                notice="Applies to all chats in this project, starting with their next message."
              />
            </CloudProjectPluginsTab>
          ),
        },
        {
          id: 'host',
          label: 'Host',
          content: (
            <CloudProjectHostTab
              hostModeEnabled={hostModeEnabled}
              onHostModeChange={setHostModeEnabled}
              portsFieldId={hostPortsId}
              portsText={hostPortsText}
              onPortsTextChange={setHostPortsText}
              portsError={hostPortsError}
              routesVisible={settings.hostModeEnabled}
              routes={hostRoutesOf(sandboxRoutes, sandboxRoutesFailed)}
              onRefreshRoutes={() => {
                setSandboxRoutes(null);
                setSandboxRoutesFailed(false);
                setSandboxRoutesReads((count) => count + 1);
              }}
            />
          ),
        },
      ]}
      {...(onDelete === undefined ? {} : { onDelete })}
      onSave={save}
      onClose={onClose}
      testIds={{
        dialog: 'cloud-project-settings-dialog',
        nameInput: 'cloud-project-settings-name',
        descriptionInput: 'cloud-project-settings-description',
        defaultModel: 'cloud-project-settings-default-model',
        retentionInput: 'cloud-project-settings-retention',
        claudeMdTextarea: 'cloud-project-settings-instructions',
        save: 'cloud-project-settings-save',
        error: 'cloud-project-settings-error',
      }}
    />
  );
}

export interface CloudProjectSettingsTarget {
  readonly projectId: string;
  readonly initialTab?: string;
}

export interface CloudProjectSettingsHostProps {
  readonly target: CloudProjectSettingsTarget;
  readonly sidebar: CloudCoworkSidebarModel;
  readonly onClose: () => void;
  readonly invoker?: CoreCoworkInvoker;
}

const OFFLINE_REFUSAL = 'The cloud is unavailable.';

export function CloudProjectSettingsHost({
  target,
  sidebar,
  onClose,
  invoker,
}: CloudProjectSettingsHostProps): JSX.Element | null {
  const online = sidebar.status === 'online' ? sidebar : null;
  const listed = online?.rows.workspaces.find(
    (workspace) => workspace.localId === target.projectId,
  );
  const [known, setKnown] = useState<{
    readonly name: string;
    readonly color: string | undefined;
  } | null>(
    listed === undefined ? null : { name: listed.name, color: listed.color },
  );
  if (
    listed !== undefined &&
    (known?.name !== listed.name || known.color !== listed.color)
  )
    setKnown({ name: listed.name, color: listed.color });
  const project =
    listed === undefined ? known : { name: listed.name, color: listed.color };
  if (project === null) return null;
  return (
    <CloudProjectSettingsDialog
      projectId={target.projectId}
      name={project.name}
      color={project.color}
      {...(target.initialTab === undefined
        ? {}
        : { initialTab: target.initialTab })}
      dangerCopy={CLOUD_PROJECT_DANGER_COPY}
      available={online !== null}
      onUpdateProject={(patch, options) =>
        online === null
          ? Promise.reject(new Error(OFFLINE_REFUSAL))
          : online.updateProject(target.projectId, patch, options)
      }
      onDelete={async (): Promise<void> => {
        if (online === null) throw new Error(OFFLINE_REFUSAL);
        await online.deleteProject(target.projectId);
        onClose();
      }}
      onClose={onClose}
      {...(invoker === undefined ? {} : { invoker })}
    />
  );
}
