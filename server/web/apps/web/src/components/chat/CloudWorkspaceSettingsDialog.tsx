'use client';

import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  isArchiveRetentionDays,
} from '@canopy/protocol/archive-retention';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
} from 'react';
import { parseEgressAllowedHosts } from '@/lib/cloud/egress-allowed-hosts';
import {
  MAX_HOST_PORTS,
  parseHostPortsInput,
  type ParsedHostPortsInput,
} from '@canopy/protocol/canopy-core/core';
import { WORKSPACE_LABEL, WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import { CORE_WORKSPACE_GET_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import type { McpHttpAuthHandler } from '@canopy/protocol/mcp-servers';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import {
  DialogModal,
  ErrorBanner,
  WorkspaceSettingsDialog,
  WorkspaceSettingsFailure,
  type WorkspaceSettingsValues,
} from '@canopy/ui-shared';
import { ACTIVE_PLUGINS_SELECTION_COPY } from '@canopy/ui-shared/lib';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { fetchCloudCapabilityCatalog } from '@/lib/cloud-client/cloud-capability-catalog';
import { readCapabilityUnavailable } from '@/lib/cloud-client/capability-unavailability';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import {
  CloudProjectHostTab,
  CloudProjectNetworkTab,
  CloudProjectPluginsTab,
  countRemoteControlPluginSelections,
  RemoteControlPluginsPicker,
} from '@canopy/ui-app';
import { useAccountMcpSeam } from '@/components/remote-control/chat/AccountMcpConnection';
import { WorkspaceTemplateShareTab } from '@/components/chat/WorkspaceTemplateShareTab';
import type { ComputerProjectSource } from '@/components/team/browser-upgrade-port';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  isCloudWorkspaceRepositoryDto,
  type CloudWorkspaceRepositoryDto,
} from '@/lib/cloud/cloud-repository-contracts';
import {
  CloudWorkspaceRepositoryTab,
  type CloudWorkspaceRepositoryTabProps,
  type CloudWorkspaceSettingsCloudGit,
} from './CloudWorkspaceRepositoryTab';
import { CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB } from './cloud-workspace-create-payload';
import { CLOUD_WORKSPACE_REPOSITORY_COPY } from './cloud-workspace-repository-presentation';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  readModelCatalogOverWebCore,
  readSandboxRoutesOverWebCore,
  saveRetentionOverWebCore,
  saveWorkspaceSettingsEdit,
  savesRetentionOverWebCore,
  savesWorkspaceSettingsOverWebCore,
  servesCloudModels,
  WorkspaceSettingsSaveError,
  type WorkspaceSettingsEdit,
  webCoreRequest,
} from './web-core-requests';

interface CloudWorkspaceSettings {
  readonly deletionRetentionDays?: number;
  readonly externalId: string;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly defaultModelDefinitionId?: string | null;
  readonly defaultAgentInstructions: string | null;
  readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  /** Sent back with a web core defaults save, which REST's PATCH checks. */
  readonly defaultPluginSelectionsRevision?: number;
  readonly sharedTemplateExternalId?: string | null;
  readonly sharedTemplateContentHash?: string | null;
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
  readonly egressAllowedHosts?: readonly string[];
  readonly createdAtMs: number;
  /**
   * How the project executes and its stored repository (REG-3021). Both ride
   * on the settings answer, Cloud Git on or off. Neither is trusted as typed:
   * `repositoryProjectOf` reads them.
   */
  readonly executionKind?: unknown;
  readonly repository?: unknown;
}

/**
 * The Repository tab's project: present only for a REPOSITORY project. Its
 * repository is null when the stored one fails the browser contract (the tab
 * then reads it again, or says it cannot). An older server sends no kind, and
 * a kind this client does not know is no repository project here; the tab is
 * display only, so neither can start any work.
 */
interface RepositoryProject {
  readonly repository: CloudWorkspaceRepositoryDto | null;
}

function repositoryProjectOf(
  settings: CloudWorkspaceSettings,
): RepositoryProject | null {
  if (settings.executionKind !== 'REPOSITORY') return null;
  return {
    repository: isCloudWorkspaceRepositoryDto(settings.repository)
      ? settings.repository
      : null,
  };
}

interface CloudWorkspaceSandboxRoute {
  readonly port: number;
  readonly url: string;
}

interface CloudWorkspaceSandboxRoutes {
  readonly hostModeEnabled: boolean;
  readonly sandboxStatus: string | null;
  readonly declaredPorts: readonly number[];
  readonly routes: readonly CloudWorkspaceSandboxRoute[];
  readonly expiresAtMs: number | null;
  readonly warnings?: readonly string[];
}

interface CloudWorkspaceSettingsPatch {
  deletionRetentionDays?: number;
  name?: string;
  description?: string | null;
  color?: string | null;
  defaultModelDefinitionId?: string | null;
  defaultAgentInstructions?: string | null;
  defaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  hostModeEnabled?: boolean;
  hostPorts?: number[];
  egressAllowedHosts?: string[];
}

const SAVE_FAILED = `Couldn't save ${WORKSPACE_LABEL.toLowerCase()} settings.`;

// The host-port rules (REG-2859) and the ports field's parser are shared with
// the server, the desktop dialog and the desktop relay (CAN-7053).
export { parseHostPortsInput, type ParsedHostPortsInput };

function hostPortsMatch(
  left: readonly number[],
  right: readonly number[],
): boolean {
  return (
    left.length === right.length &&
    left.every((port, index) => port === right[index])
  );
}

export interface CloudWorkspaceSettingsDialogProps {
  readonly workspaceLocalId: string;
  readonly trashEnabled?: boolean;
  readonly onArchive: (
    workspaceLocalId: string,
    mode: 'archive' | 'delete',
  ) => Promise<void>;
  readonly onSaved?: () => void;
  readonly onClose: () => void;
  /** Settings tab to open on — `'share'` from the sidebar's Share template. */
  readonly initialTab?: string;
  /**
   * Present only with the Cloud Git gate on for this account (REG-3021).
   * Absent, a repository project's Repository tab shows what it stored and
   * disables its actions, and never calls the dedicated repository routes.
   */
  readonly cloudGit?: CloudWorkspaceSettingsCloudGit;
  /** See `CloudWorkspaceRepositoryTabProps.composition`. */
  readonly composition?: CloudWorkspaceRepositoryTabProps['composition'];
  /**
   * The web core connection, with `canopy-web-core-client` on (CAN-6093):
   * Save sends what it serves over it, and retention over the REST PATCH.
   * Absent or null, Save is the REST PATCH alone.
   */
  readonly webCore?: WebCoreConnection | null;
  /**
   * The directly controlled computer: the Share tab's team flow brings its
   * Personal projects (CAN-7440).
   */
  readonly computerProjects?: ComputerProjectSource | null;
}

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function hasStringFields(
  value: unknown,
  fields: readonly string[],
): value is Record<string, string> {
  return (
    isRecord(value) && fields.every((field) => typeof value[field] === 'string')
  );
}

const MCP_HTTP_AUTH_HANDLERS: Record<McpHttpAuthHandler, true> = {
  canopy: true,
  provider: true,
  account: true,
};

function isMcpHttpAuthPreference(value: unknown): boolean {
  if (
    !isRecord(value) ||
    typeof value.handler !== 'string' ||
    !Object.hasOwn(MCP_HTTP_AUTH_HANDLERS, value.handler) ||
    !isRecord(value.target)
  ) {
    return false;
  }
  if (value.target.kind === 'standalone') {
    return hasStringFields(value.target, ['serverId', 'configId']);
  }
  return (
    value.target.kind === 'plugin' &&
    hasStringFields(value.target, ['marketplaceId', 'pluginName', 'serverName'])
  );
}

function isPluginSelections(
  value: unknown,
): value is RemoteControlChatTabPluginSelections {
  return (
    isRecord(value) &&
    isStringArray(value.collectionIds) &&
    (value.bundleIds === undefined || isStringArray(value.bundleIds)) &&
    Array.isArray(value.skillRefs) &&
    value.skillRefs.every((entry) =>
      hasStringFields(entry, ['sourceId', 'skillName']),
    ) &&
    Array.isArray(value.pluginRefs) &&
    value.pluginRefs.every((entry) =>
      hasStringFields(entry, ['marketplaceId', 'pluginName']),
    ) &&
    (value.mcpServerRefs === undefined ||
      (Array.isArray(value.mcpServerRefs) &&
        value.mcpServerRefs.every((entry) =>
          hasStringFields(entry, ['serverId', 'configId']),
        ))) &&
    (value.mcpHttpAuthPreferences === undefined ||
      (Array.isArray(value.mcpHttpAuthPreferences) &&
        value.mcpHttpAuthPreferences.every(isMcpHttpAuthPreference)))
  );
}

function isPortNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'number')
  );
}

function isWorkspaceSettings(value: unknown): value is CloudWorkspaceSettings {
  return (
    isRecord(value) &&
    typeof value.externalId === 'string' &&
    typeof value.name === 'string' &&
    isNullableString(value.description) &&
    isNullableString(value.color) &&
    (value.defaultModelDefinitionId === undefined ||
      isNullableString(value.defaultModelDefinitionId)) &&
    isNullableString(value.defaultAgentInstructions) &&
    (value.defaultPluginSelections === null ||
      isPluginSelections(value.defaultPluginSelections)) &&
    (value.defaultPluginSelectionsRevision === undefined ||
      typeof value.defaultPluginSelectionsRevision === 'number') &&
    typeof value.hostModeEnabled === 'boolean' &&
    isPortNumberArray(value.hostPorts) &&
    (value.egressAllowedHosts === undefined ||
      isStringArray(value.egressAllowedHosts)) &&
    typeof value.createdAtMs === 'number' &&
    (value.deletionRetentionDays === undefined ||
      isArchiveRetentionDays(value.deletionRetentionDays))
  );
}

/**
 * A failed route as our own sentence. The route's `{ error }` text rides along
 * as `details` for Copy details and never renders: settings never show
 * server text.
 */
async function settingsFailure(
  response: Pick<Response, 'json'>,
  message: string,
): Promise<WorkspaceSettingsFailure> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.error === 'string' && body.error.trim()) {
      return new WorkspaceSettingsFailure(message, body.error);
    }
  } catch {
    return new WorkspaceSettingsFailure(message);
  }
  return new WorkspaceSettingsFailure(message);
}

const MODELS_FAILED = "Couldn't load models. Reopen settings to retry.";

/**
 * The default model picker's options, from `GET /api/cloud/models` for the
 * project. With a web core connection serving `core.catalog.snapshot.get`
 * revision 2 (CAN-6093), from its `cloudModels`, which is that body.
 */
export async function fetchWorkspaceModelOptions(
  workspaceExternalId: string,
  webCore: WebCoreConnection | null,
): Promise<{ id: string; label: string; disabled: boolean }[]> {
  let body: unknown;
  if (webCore !== null && servesCloudModels(webCore)) {
    body = await readModelCatalogOverWebCore(
      webCore,
      { workspaceId: workspaceExternalId },
      // A project default never names an own-key model; the route read below
      // doesn't opt in to them either.
      { providerKeyModels: false },
    ).catch(() => {
      throw new Error(MODELS_FAILED);
    });
  } else {
    const response = await fetchBackendUrl(
      `/cloud/models?workspaceId=${encodeURIComponent(workspaceExternalId)}`,
    );
    if (!response.ok) throw new Error(MODELS_FAILED);
    body = await response.json();
  }
  if (!isRecord(body) || !Array.isArray(body.models))
    throw new Error(MODELS_FAILED);
  const options: { id: string; label: string; disabled: boolean }[] = [];
  for (const model of body.models) {
    if (
      !isRecord(model) ||
      typeof model.id !== 'string' ||
      typeof model.label !== 'string'
    )
      throw new Error(MODELS_FAILED);
    options.push({
      id: model.id,
      label: model.label,
      disabled: model.libraryEligibility === 'locked',
    });
  }
  return options;
}

/**
 * A settings save's answer as the dialog reads it: the settings it stored,
 * the dialog's new diff baseline, and the warnings of a save that landed.
 */
export interface SavedWorkspaceSettings {
  readonly settings: CloudWorkspaceSettings | null;
  readonly warnings: string[];
}

function savedSettingsOf(body: unknown): SavedWorkspaceSettings {
  return {
    settings:
      isRecord(body) && isWorkspaceSettings(body.workspace)
        ? body.workspace
        : null,
    warnings:
      isRecord(body) && Array.isArray(body.warnings)
        ? body.warnings.filter(
            (warning): warning is string => typeof warning === 'string',
          )
        : [],
  };
}

/** The REST PATCH of `patch`. */
export async function patchWorkspaceSettings(
  workspaceExternalId: string,
  patch: CloudWorkspaceSettingsPatch,
): Promise<SavedWorkspaceSettings> {
  const response = await fetchBackendUrl(
    `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}`,
    {
      method: 'PATCH',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
  if (!response.ok) {
    throw await settingsFailure(response, SAVE_FAILED);
  }
  // A 2xx can still carry warnings: the save landed but a best-effort side
  // effect (the sandbox ports sync) did not.
  return savedSettingsOf(await response.json().catch((): null => null));
}

/**
 * Trash retention alone, a Save's last call. With a web core connection
 * serving `core.workspace.cowork.update` revision 2 (CAN-6093), over it,
 * its stored settings read as the PATCH's `workspace`; otherwise the PATCH.
 */
export async function saveWorkspaceRetention(
  workspaceExternalId: string,
  deletionRetentionDays: number,
  webCore: WebCoreConnection | null,
): Promise<SavedWorkspaceSettings> {
  if (webCore === null || !savesRetentionOverWebCore(webCore))
    return patchWorkspaceSettings(workspaceExternalId, {
      deletionRetentionDays,
    });
  return savedSettingsOf(
    await saveRetentionOverWebCore(
      webCore,
      workspaceExternalId,
      deletionRetentionDays,
    ).catch((error: unknown) => {
      throw new WorkspaceSettingsFailure(
        SAVE_FAILED,
        error instanceof Error ? error.message : undefined,
      );
    }),
  );
}

/**
 * The settings GET's body. With a web core connection that advertises
 * `core.workspace.get` revision 2 (CAN-6093), its `cloudSettings`, which is
 * that body: its `workspace` with `defaultPluginSelectionsUnavailable`.
 */
async function readSettingsBody(
  workspaceExternalId: string,
  webCore: WebCoreConnection | null,
): Promise<unknown> {
  const failed = `Couldn't load ${WORKSPACE_LABEL.toLowerCase()} settings.`;
  if (
    webCore !== null &&
    (webCore.schemaRevision?.('core.workspace.get') ?? 1) >=
      CORE_WORKSPACE_GET_SCHEMA_REVISION
  ) {
    const got = await webCoreRequest(webCore, 'core.workspace.get', {
      workspaceId: workspaceExternalId,
      revision: CORE_WORKSPACE_GET_SCHEMA_REVISION,
    }).catch((error: unknown) => {
      throw error instanceof Error
        ? new WorkspaceSettingsFailure(failed, error.message)
        : new WorkspaceSettingsFailure(failed);
    });
    if (!isRecord(got) || !isRecord(got.cloudSettings)) return null;
    const { defaultPluginSelectionsUnavailable, ...workspace } =
      got.cloudSettings;
    return { workspace, defaultPluginSelectionsUnavailable };
  }
  const response = await fetchBackendUrl(
    `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/settings`,
    {
      cache: 'no-store',
    },
  );
  if (!response.ok) throw await settingsFailure(response, failed);
  return response.json();
}

export async function fetchWorkspaceSettings(
  workspaceExternalId: string,
  webCore: WebCoreConnection | null = null,
): Promise<{
  readonly settings: CloudWorkspaceSettings;
  readonly unavailable: readonly CapabilityUnavailable[];
}> {
  const body = await readSettingsBody(workspaceExternalId, webCore);
  if (!isRecord(body) || !isWorkspaceSettings(body.workspace)) {
    throw new Error(
      `${WORKSPACE_LABEL} settings returned an invalid response.`,
    );
  }
  return {
    settings: body.workspace,
    // Default plugins chats cannot use (REG-3042), listed with their status.
    unavailable:
      readCapabilityUnavailable(body.defaultPluginSelectionsUnavailable) ?? [],
  };
}

function isSandboxRoute(value: unknown): value is CloudWorkspaceSandboxRoute {
  return (
    isRecord(value) &&
    typeof value.port === 'number' &&
    typeof value.url === 'string'
  );
}

function isSandboxRoutes(value: unknown): value is CloudWorkspaceSandboxRoutes {
  return (
    isRecord(value) &&
    typeof value.hostModeEnabled === 'boolean' &&
    isNullableString(value.sandboxStatus) &&
    isPortNumberArray(value.declaredPorts) &&
    Array.isArray(value.routes) &&
    value.routes.every(isSandboxRoute) &&
    (value.expiresAtMs === null || typeof value.expiresAtMs === 'number') &&
    (value.warnings === undefined || isStringArray(value.warnings))
  );
}

async function fetchWorkspaceSandboxRoutes(
  workspaceExternalId: string,
): Promise<CloudWorkspaceSandboxRoutes> {
  const response = await fetchBackendUrl(
    `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/sandbox-routes`,
    {
      cache: 'no-store',
    },
  );
  if (!response.ok) {
    throw await settingsFailure(
      response,
      `Couldn't check the ${WORKSPACE_LABEL.toLowerCase()} sandbox.`,
    );
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || !isSandboxRoutes(body.sandboxRoutes)) {
    throw new Error(
      `${WORKSPACE_LABEL} sandbox routes returned an invalid response.`,
    );
  }
  return body.sandboxRoutes;
}

function nullableText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizedSelections(
  selections: RemoteControlChatTabPluginSelections,
): RemoteControlChatTabPluginSelections | null {
  return countRemoteControlPluginSelections(selections) > 0 ? selections : null;
}

function selectionsMatch(
  left: RemoteControlChatTabPluginSelections | null,
  right: RemoteControlChatTabPluginSelections | null,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function CloudWorkspaceSettingsDialog({
  trashEnabled = false,
  workspaceLocalId,
  onArchive,
  onSaved,
  onClose,
  initialTab,
  cloudGit,
  composition,
  webCore = null,
  computerProjects,
}: CloudWorkspaceSettingsDialogProps): JSX.Element {
  const workspaceExternalId = cloudExternalIdOf(workspaceLocalId);
  const [settings, setSettings] = useState<CloudWorkspaceSettings | null>(null);
  // The repository the Repository tab last read, kept here because the tab
  // unmounts when another is chosen: coming back must not show the setup as it
  // was when the dialog loaded. A newer settings read supersedes it.
  const [repositoryRead, setRepositoryRead] =
    useState<CloudWorkspaceRepositoryDto | null>(null);
  // Only the latest refetch after a Retry setup may land (and none once the
  // dialog is gone).
  const settingsRefetchRef = useRef(0);
  useEffect(
    () => (): void => {
      settingsRefetchRef.current += 1;
    },
    [],
  );
  const [catalog, setCatalog] = useState<RemoteControlPluginCatalog | null>(
    null,
  );
  const [pluginSelections, setPluginSelections] =
    useState<RemoteControlChatTabPluginSelections>(EMPTY_SELECTIONS);
  const [hostModeEnabled, setHostModeEnabled] = useState(false);
  const hostPortsId = useId();
  const egressHostsId = useId();
  const [hostPortsText, setHostPortsText] = useState('');
  const [egressHostsText, setEgressHostsText] = useState('');
  const [hostPortsBaseline, setHostPortsBaseline] = useState<readonly number[]>(
    [],
  );
  const hostPortsDirtyRef = useRef(false);
  // A previous save reported the sandbox ports sync failed. The next save must
  // then carry the host fields even when they look unchanged, so the server
  // (which records the drift) gets a patch to retry the sync on.
  const [hostSyncFailed, setHostSyncFailed] = useState(false);
  const [modelOptions, setModelOptions] = useState<
    readonly { id: string; label: string; disabled: boolean }[]
  >([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<string>();
  const [loadError, setLoadError] = useState<{
    readonly message: string;
    readonly details?: string;
  } | null>(null);

  // Read when a load starts, so a connection change never reloads, and resets,
  // an open dialog.
  const webCoreRef = useRef(webCore);
  useEffect(() => {
    webCoreRef.current = webCore;
  }, [webCore]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => {
        if (!cancelled) {
          setModelsLoading(true);
          setModelsError(undefined);
        }
        return fetchWorkspaceModelOptions(
          workspaceExternalId,
          webCoreRef.current,
        );
      })
      .then((options): void => {
        if (!cancelled) setModelOptions(options);
      })
      .catch((): void => {
        if (!cancelled) setModelsError(MODELS_FAILED);
      })
      .finally((): void => {
        if (!cancelled) setModelsLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [workspaceExternalId]);
  const [defaultsUnavailable, setDefaultsUnavailable] = useState<
    readonly CapabilityUnavailable[]
  >([]);
  // Sandbox state (REG-2860): fetched once settings load, and again on
  // Refresh. The declared-port snapshot is useful even while Host is off;
  // live routes remain hidden until the saved setting is on.
  const [sandboxRoutes, setSandboxRoutes] =
    useState<CloudWorkspaceSandboxRoutes | null>(null);
  const [sandboxRoutesFailed, setSandboxRoutesFailed] = useState(false);
  const [sandboxRoutesFetchCount, setSandboxRoutesFetchCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      fetchWorkspaceSettings(workspaceExternalId, webCoreRef.current),
      // Defaults use the same owner lanes that this workspace's chats resolve.
      fetchCloudCapabilityCatalog({ workspaceId: workspaceExternalId }),
    ])
      .then(([{ settings: nextSettings, unavailable }, nextCatalog]) => {
        if (cancelled) return;
        if (nextCatalog === null) {
          // Deliberately fail-loud: proceeding with a missing catalog would
          // let a save persist an empty plugin selection set. Reopening the
          // dialog retries the load.
          throw new Error("Couldn't load the capability catalog.");
        }
        setSettings(nextSettings);
        setDefaultsUnavailable(unavailable);
        setCatalog(nextCatalog);
        setPluginSelections(
          nextSettings.defaultPluginSelections ?? EMPTY_SELECTIONS,
        );
        setHostModeEnabled(nextSettings.hostModeEnabled);
        hostPortsDirtyRef.current = false;
        setHostPortsBaseline(nextSettings.hostPorts);
        setHostPortsText(nextSettings.hostPorts.join(', '));
        setEgressHostsText((nextSettings.egressAllowedHosts ?? []).join('\n'));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : `Couldn't load ${WORKSPACE_LABEL.toLowerCase()} settings.`;
        setLoadError(
          error instanceof WorkspaceSettingsFailure &&
            error.details !== undefined
            ? { message, details: error.details }
            : { message },
        );
      });
    return (): void => {
      cancelled = true;
    };
  }, [workspaceExternalId]);

  // A Retry setup answered: read the settings again, so the dialog holds what
  // the server now stores. A failed read changes nothing; the tab already
  // shows the answer it got.
  const refetchSettings = useCallback((): Promise<void> => {
    settingsRefetchRef.current += 1;
    const refetch = settingsRefetchRef.current;
    return fetchWorkspaceSettings(workspaceExternalId, webCoreRef.current).then(
      ({ settings: next }) => {
        if (refetch !== settingsRefetchRef.current) return;
        setSettings(next);
        setRepositoryRead(null);
      },
      (): void => undefined,
    );
  }, [workspaceExternalId]);

  const refreshPluginCatalog = useCallback(async (): Promise<void> => {
    const next = await fetchCloudCapabilityCatalog({
      forceRefresh: true,
      workspaceId: workspaceExternalId,
    });
    if (next) setCatalog(next);
  }, [workspaceExternalId]);
  const accountMcpSeam = useAccountMcpSeam(refreshPluginCatalog);

  const hostRoutesVisible = settings?.hostModeEnabled === true;
  const settingsLoaded = settings !== null;
  useEffect(() => {
    if (!settingsLoaded) return;
    // No synchronous state reset here: the initial state is already "loading",
    // and the Refresh handler resets it before bumping the fetch count.
    let cancelled = false;
    void (
      webCore === null
        ? fetchWorkspaceSandboxRoutes(workspaceExternalId)
        : readSandboxRoutesOverWebCore(webCore, workspaceExternalId)
    )
      .then((next) => {
        if (!cancelled) {
          setSandboxRoutes(next);
          // Core's declared ports are the display and edit baseline. Keep the
          // persisted workspace value in settings so an off-to-on transition
          // can explicitly persist the displayed declaration before sync.
          setHostPortsBaseline(next.declaredPorts);
          if (!hostPortsDirtyRef.current) {
            setHostPortsText(next.declaredPorts.join(', '));
          }
        }
      })
      .catch(() => {
        if (!cancelled) setSandboxRoutesFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [webCore, workspaceExternalId, settingsLoaded, sandboxRoutesFetchCount]);

  if (!settings) {
    return (
      <DialogModal
        onClose={onClose}
        title={`${WORKSPACE_LABEL} settings`}
        maxWidth="2xl"
        dataTestId="cloud-workspace-settings-dialog"
      >
        {loadError ? (
          <div>
            <ErrorBanner
              errorSource="cloud-workspace-settings-dialog-load"
              className=""
              error={loadError.message}
              details={loadError.details}
            />
          </div>
        ) : (
          <div className="text-s fg-secondary" role="status">
            {`Loading ${WORKSPACE_LABEL.toLowerCase()} settings…`}
          </div>
        )}
      </DialogModal>
    );
  }

  const hostPortsParse = parseHostPortsInput(hostPortsText);
  const hostPortsError =
    hostModeEnabled && !hostPortsParse.ok ? hostPortsParse.error : null;

  /**
   * What `values` and the other tabs change against the stored settings; the
   * save sends exactly this. `retrySync` also carries the host fields after a
   * save whose sandbox ports sync failed. Throws on a value that cannot be
   * saved.
   */
  const buildPatch = (
    values: WorkspaceSettingsValues,
    retrySync: boolean,
  ): CloudWorkspaceSettingsPatch => {
    const patch: CloudWorkspaceSettingsPatch = {};
    if (
      trashEnabled &&
      values.deletionRetentionDays !== undefined &&
      values.deletionRetentionDays !== settings.deletionRetentionDays
    )
      patch.deletionRetentionDays = values.deletionRetentionDays;
    const egress = parseEgressAllowedHosts(
      egressHostsText
        .split(/[\n,]/)
        .map((host) => host.trim())
        .filter(Boolean),
    );
    if (!egress.ok) throw new Error(egress.error);
    if (
      JSON.stringify(egress.hosts) !==
      JSON.stringify(settings.egressAllowedHosts ?? [])
    )
      patch.egressAllowedHosts = egress.hosts;
    if (values.name !== settings.name) patch.name = values.name;
    const description = nullableText(values.description ?? '');
    if (description !== settings.description) patch.description = description;
    const color = values.color ?? null;
    if (color !== settings.color) patch.color = color;
    if (
      values.defaultModelDefinitionId !== undefined &&
      values.defaultModelDefinitionId !==
        (settings.defaultModelDefinitionId ?? null)
    ) {
      patch.defaultModelDefinitionId = values.defaultModelDefinitionId;
    }
    const instructions = nullableText(values.content);
    if (instructions !== settings.defaultAgentInstructions) {
      patch.defaultAgentInstructions = instructions;
    }
    const normalizedPluginSelections = normalizedSelections(pluginSelections);
    if (
      !selectionsMatch(
        normalizedPluginSelections,
        settings.defaultPluginSelections,
      )
    ) {
      patch.defaultPluginSelections = normalizedPluginSelections;
    }
    if (hostModeEnabled !== settings.hostModeEnabled || retrySync) {
      patch.hostModeEnabled = hostModeEnabled;
    }
    // The ports field is only editable — and therefore only validated and
    // saved — while host mode is on. Turning the toggle off leaves the stored
    // list alone, so re-enabling restores it. After a warned save the ports
    // are sent even when they match the (possibly stale) baseline, so a
    // removal typed into the reopened dialog can never be silently dropped.
    if (hostModeEnabled) {
      if (!hostPortsParse.ok) throw new Error(hostPortsParse.error);
      if (
        retrySync ||
        !settings.hostModeEnabled ||
        !hostPortsMatch(hostPortsParse.ports, hostPortsBaseline)
      ) {
        patch.hostPorts = hostPortsParse.ports;
      }
    }
    return patch;
  };

  /** Edits on any tab that Save would write, so leaving the page discards them. */
  const hasUnsavedChanges = (values: WorkspaceSettingsValues): boolean => {
    try {
      return Object.keys(buildPatch(values, false)).length > 0;
    } catch {
      // A value Save would refuse is still an edit.
      return true;
    }
  };

  /**
   * A save's answer: moves the diff baseline to what the server now stores
   * and answers the warnings of a save that landed. The dialog stays mounted
   * on the warning path, so the baseline must move, or the next save would
   * be diffed against pre-save state and could drop an edit as "unchanged".
   */
  const applySaved = ({
    settings: stored,
    warnings,
  }: SavedWorkspaceSettings): string[] => {
    if (stored !== null) {
      setSettings(stored);
      // What the save answered is newer than what the tab last read.
      setRepositoryRead(null);
    }
    return warnings;
  };

  /** The REST PATCH, applied. */
  const patchSettings = async (
    patch: CloudWorkspaceSettingsPatch,
  ): Promise<string[]> =>
    applySaved(await patchWorkspaceSettings(workspaceExternalId, patch));

  const saved = (warnings: readonly string[]): void => {
    onSaved?.();
    if (warnings.length > 0) {
      setHostSyncFailed(true);
      throw new Error(warnings.join(' '));
    }
    setHostSyncFailed(false);
  };

  /**
   * What a web core save stored is the baseline until the re-read answers,
   * so a failed re-read cannot diff a later revert as unchanged. A saved
   * defaults revision is unknown until then, so the next defaults save goes
   * unchecked, as a PATCH without one does.
   */
  const setSavedBaseline = (stored: WorkspaceSettingsEdit): void =>
    setSettings((current) => {
      if (current === null) return current;
      const { defaultPluginSelectionsRevision, ...rest } = current;
      return {
        ...rest,
        ...stored,
        ...(stored.defaultPluginSelections === undefined &&
        defaultPluginSelectionsRevision !== undefined
          ? { defaultPluginSelectionsRevision }
          : {}),
      };
    });

  const save = async (values: WorkspaceSettingsValues): Promise<void> => {
    const patch = buildPatch(values, hostSyncFailed);
    if (Object.keys(patch).length === 0) return;
    const { deletionRetentionDays, ...edit } = patch;
    if (!savesWorkspaceSettingsOverWebCore(webCore, edit)) {
      saved(await patchSettings(patch));
      return;
    }
    let warnings: readonly string[];
    try {
      warnings = await saveWorkspaceSettingsEdit(
        webCore,
        workspaceExternalId,
        edit,
        deletionRetentionDays,
        settings.defaultPluginSelectionsRevision,
        {
          stored: setSavedBaseline,
          warned: () => setHostSyncFailed(true),
          saved: () => onSaved?.(),
          reread: refetchSettings,
          patch: async (retention) =>
            applySaved(
              await saveWorkspaceRetention(
                workspaceExternalId,
                retention.deletionRetentionDays,
                webCore,
              ),
            ),
        },
      );
    } catch (error) {
      throw error instanceof WorkspaceSettingsSaveError
        ? new WorkspaceSettingsFailure(SAVE_FAILED, error.details)
        : error;
    }
    saved(warnings);
  };

  const repositoryProject = repositoryProjectOf(settings);

  return (
    <WorkspaceSettingsDialog
      workspaceName={settings.name}
      modelOptions={modelOptions}
      modelsLoading={modelsLoading}
      modelsError={modelsError}
      initialValues={{
        defaultModelDefinitionId: settings.defaultModelDefinitionId ?? null,
        name: settings.name,
        description: settings.description ?? '',
        color: settings.color ?? undefined,
        content: settings.defaultAgentInstructions ?? '',
        scripts: {},
        ...(trashEnabled
          ? {
              deletionRetentionDays:
                settings.deletionRetentionDays ??
                DEFAULT_ARCHIVE_RETENTION_DAYS,
            }
          : {}),
      }}
      tabs={['details', 'claude-md', 'danger']}
      showDescription
      tabLabels={{ 'claude-md': 'Instructions' }}
      claudeMdCopy={{
        title: 'Instructions',
        description: `Extra instructions for agents in this ${WORKSPACE_LABEL.toLowerCase()}. Applies to new chats in this ${WORKSPACE_LABEL.toLowerCase()}.`,
      }}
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
                cloudScope
                catalog={catalog}
                selections={pluginSelections}
                brandDisplayName="your cloud account"
                onChange={setPluginSelections}
                selectionCopy={ACTIVE_PLUGINS_SELECTION_COPY}
                accountMcp={accountMcpSeam}
                unavailable={defaultsUnavailable}
                notice={`Applies to all chats in this ${WORKSPACE_LABEL.toLowerCase()}, starting with their next message.`}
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
              onPortsTextChange={(text) => {
                hostPortsDirtyRef.current = true;
                setHostPortsText(text);
              }}
              portsError={hostPortsError}
              routesVisible={hostRoutesVisible}
              routes={
                sandboxRoutesFailed ||
                (sandboxRoutes?.warnings?.length ?? 0) > 0
                  ? { state: 'unavailable' }
                  : sandboxRoutes === null
                    ? { state: 'checking' }
                    : {
                        state: 'ready',
                        routes: sandboxRoutes.routes,
                        expiresAtMs: sandboxRoutes.expiresAtMs,
                      }
              }
              onRefreshRoutes={() => {
                setSandboxRoutes(null);
                setSandboxRoutesFailed(false);
                setSandboxRoutesFetchCount((count) => count + 1);
              }}
            />
          ),
        },
        {
          id: 'share',
          label: 'Share',
          content: (values: WorkspaceSettingsValues) => {
            const description = nullableText(values.description ?? '');
            const color = values.color ?? null;
            const defaultAgentInstructions = nullableText(values.content);
            const defaultPluginSelections =
              normalizedSelections(pluginSelections);
            return (
              <WorkspaceTemplateShareTab
                workspaceExternalId={workspaceExternalId}
                computerProjects={computerProjects}
                webCore={webCore}
                draft={{
                  name: values.name,
                  description,
                  color,
                  defaultAgentInstructions,
                  defaultPluginSelections,
                }}
                draftIsPersisted={
                  values.name === settings.name &&
                  description === settings.description &&
                  color === settings.color &&
                  defaultAgentInstructions ===
                    settings.defaultAgentInstructions &&
                  selectionsMatch(
                    defaultPluginSelections,
                    settings.defaultPluginSelections,
                  )
                }
              />
            );
          },
        },
        ...(repositoryProject === null
          ? []
          : [
              {
                id: CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB,
                label: CLOUD_WORKSPACE_REPOSITORY_COPY.tabLabel,
                content: (values: WorkspaceSettingsValues) => (
                  <CloudWorkspaceRepositoryTab
                    workspaceId={workspaceExternalId}
                    repository={repositoryRead ?? repositoryProject.repository}
                    cloudGit={cloudGit}
                    unsavedChanges={hasUnsavedChanges(values)}
                    onRepositoryChange={setRepositoryRead}
                    onRetried={refetchSettings}
                    composition={composition}
                  />
                ),
              },
            ]),
      ]}
      dangerVariant={trashEnabled ? 'warning' : undefined}
      secondaryDanger={
        trashEnabled
          ? {
              copy: {
                title: 'Delete workspace',
                description: `Deleted workspaces are kept for ${settings.deletionRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS} days, then removed. You can restore it from Archived and deleted. Already-deleted chats keep their existing removal dates.`,
                triggerLabel: 'Delete workspace…',
                confirmLabel: 'Delete',
                confirmInProgressLabel: 'Deleting…',
              },
              onConfirm: () => onArchive(workspaceLocalId, 'delete'),
            }
          : undefined
      }
      dangerCopy={
        trashEnabled
          ? {
              title: 'Archive workspace',
              description:
                'Archived workspaces are kept until you delete them. Already-deleted chats keep their existing removal dates.',
              triggerLabel: 'Archive workspace…',
              confirmLabel: 'Archive',
              confirmInProgressLabel: 'Archiving…',
            }
          : {
              title: `Archive ${WORKSPACE_LABEL.toLowerCase()}`,
              description: `Archive this ${WORKSPACE_LABEL.toLowerCase()} and its chats. Archived ${WORKSPACE_LABEL_PLURAL.toLowerCase()} no longer appear in the sidebar.`,
              triggerLabel: `Archive ${WORKSPACE_LABEL.toLowerCase()}…`,
              confirmLabel: 'Confirm archive',
              confirmInProgressLabel: 'Archiving…',
            }
      }
      initialTab={initialTab}
      onSave={save}
      onDelete={() => onArchive(workspaceLocalId, 'archive')}
      onClose={onClose}
      testIds={{
        dialog: 'cloud-workspace-settings-dialog',
        defaultModel: 'cloud-workspace-settings-default-model',
        nameInput: 'cloud-workspace-settings-name',
        descriptionInput: 'cloud-workspace-settings-description',
        claudeMdTextarea: 'cloud-workspace-settings-instructions',
        danger: 'cloud-workspace-settings-danger',
        retentionInput: 'cloud-workspace-settings-retention',
        secondaryDanger: 'cloud-workspace-settings-delete',
        error: 'cloud-workspace-settings-error',
        save: 'cloud-workspace-settings-save',
      }}
    />
  );
}
