'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import {
  McpWorkspaceDefaultsSection,
  type McpWorkspaceDefaultsChoice,
} from '@canopy/ui-app';
import {
  hasMcpServerRef,
  type McpServerSelectionRef,
} from '@canopy/ui-app/capability';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { readPersistedRemoteControlTarget } from '@/components/remote-control/remote-control-selection-persistence';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { SidebarStoreContext } from '@/components/remote-control/sidebar/sidebar-context';
import {
  cloudExternalIdOf,
  cloudWorkspaceLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  disableMcpServerInCloudWorkspace,
  enableMcpServerInCloudWorkspace,
  fetchCloudWorkspaceDefaults,
  onlineWebCore,
  type CloudWorkspaceDefaults,
} from '@/lib/cloud-client/cloud-workspace-defaults';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { useMcpRouteWebCore } from '@/components/use-account-recommended-connectors';

const NO_OTHER_ACCOUNTS: readonly string[] = [];

/** A cloud project a signed-in MCP server can be added to. */
export interface McpWorkspaceTarget {
  readonly externalId: string;
  readonly name: string;
}

/** The external id a sidebar workspace id names, or null for a non-cloud row. */
function cloudWorkspaceExternalId(localId: string): string | null {
  const externalId = cloudExternalIdOf(localId);
  return cloudWorkspaceLocalId(externalId) === localId ? externalId : null;
}

/**
 * The cloud workspace the user last had open in `/chat`, by external id, or
 * null when that was a desktop workspace, a standalone chat, or nothing.
 */
function persistedCloudWorkspaceExternalId(): string | null {
  const target = readPersistedRemoteControlTarget(CHAT_SHELL_SESSION_ID);
  if (target?.kind !== 'workspace' && target?.kind !== 'worktree') return null;
  return cloudWorkspaceExternalId(target.workspaceLocalId);
}

/** A project's defaults over `live`, else REST; once over REST when a drop failed the web core read. */
async function readProjectDefaults(
  externalId: string,
  live: WebCoreConnection | null,
): Promise<CloudWorkspaceDefaults | null> {
  return (
    (await fetchCloudWorkspaceDefaults(externalId, undefined, live)) ??
    (live === null ? null : fetchCloudWorkspaceDefaults(externalId))
  );
}

function subscribeNothing(): () => void {
  return (): void => undefined;
}

function serverSnapshotNull(): null {
  return null;
}

/** The app rail's shell state, or null outside the signed-in chrome. */
function useRailSnapshot(): RemoteControlSessionShellState | null {
  const store = useContext(SidebarStoreContext);
  return useSyncExternalStore(
    store ? store.subscribeValue : subscribeNothing,
    (): RemoteControlSessionShellState | null =>
      store?.getValue().snapshot ?? null,
    serverSnapshotNull,
  );
}

function railCloudWorkspaces(
  snapshot: RemoteControlSessionShellState | null,
): McpWorkspaceTarget[] {
  return (snapshot?.workspaces ?? []).flatMap(
    (workspace): McpWorkspaceTarget[] => {
      if (workspace.backend !== 'cloud' || workspace.sharedFrom) return [];
      const externalId = cloudWorkspaceExternalId(workspace.localId);
      return externalId === null ? [] : [{ externalId, name: workspace.name }];
    },
  );
}

/**
 * The cloud projects the Marketplace offers for a signed-in server: the one
 * last open in `/chat` first, then the rest of the rail's cloud projects.
 * Empty while disabled or with no cloud project to name.
 */
export function useMarketplaceWorkspaces(
  enabled: boolean,
): readonly McpWorkspaceTarget[] {
  const snapshot = useRailSnapshot();
  const persistedId = useSyncExternalStore(
    subscribeNothing,
    persistedCloudWorkspaceExternalId,
    serverSnapshotNull,
  );
  const rail = useMemo(() => railCloudWorkspaces(snapshot), [snapshot]);
  const persistedInRail = rail.some(
    (workspace): boolean => workspace.externalId === persistedId,
  );
  const [persistedName, setPersistedName] = useState<{
    externalId: string;
    name: string;
  } | null>(null);
  const webCore = useMcpRouteWebCore();
  useEffect(() => {
    // The route's connection is opening: read once, over it.
    if (!enabled || persistedId === null || persistedInRail || webCore === null)
      return;
    let cancelled = false;
    void onlineWebCore(webCore ?? null)
      .then((live) => readProjectDefaults(persistedId, live))
      .then((defaults) => {
        if (!cancelled && defaults !== null)
          setPersistedName({ externalId: persistedId, name: defaults.name });
      });
    return (): void => {
      cancelled = true;
    };
  }, [enabled, persistedId, persistedInRail, webCore]);
  return useMemo((): readonly McpWorkspaceTarget[] => {
    if (!enabled) return [];
    const persisted =
      rail.find((workspace): boolean => workspace.externalId === persistedId) ??
      (persistedName?.externalId === persistedId ? persistedName : null);
    return persisted === null
      ? rail
      : [
          persisted,
          ...rail.filter(
            (workspace): boolean => workspace.externalId !== persistedId,
          ),
        ];
  }, [enabled, persistedId, persistedName, rail]);
}

interface CloudMcpWorkspaceDefaultsProps {
  readonly workspaces: readonly McpWorkspaceTarget[];
  readonly serverRef: McpServerSelectionRef;
  /** Signed in: offer adding it. Otherwise the section only shows projects that already have it. */
  readonly signedIn: boolean;
  /**
   * The person's other accounts of this connector, by configuration: adding
   * this one to a project drops them there (CAN-6229).
   */
  readonly otherAccountConfigIds?: readonly string[];
}

/**
 * Where a signed-in account server is on by default across the user's cloud
 * projects, with Add and Remove. Each project's stored defaults are read when
 * this mounts, so the panel never shows a stale answer from an earlier visit.
 */
export function CloudMcpWorkspaceDefaults({
  workspaces,
  serverRef,
  signedIn,
  otherAccountConfigIds = NO_OTHER_ACCOUNTS,
}: CloudMcpWorkspaceDefaultsProps): JSX.Element | null {
  const { serverId, configId } = serverRef;
  // Keyed on identities, not the array: the rail republishes its snapshot on
  // every live update, and each read here is a request per project.
  const requestKey = [
    serverId,
    configId,
    ...workspaces.map((workspace) => workspace.externalId),
  ].join('\n');
  const [result, setResult] = useState<{
    key: string;
    enabled: Readonly<Record<string, boolean | undefined>>;
  } | null>(null);
  // `/portal/plugins/mcp`'s connection (CAN-6924); REST on other routes.
  const webCore = useMcpRouteWebCore();
  useEffect(() => {
    // The route's connection is opening: read once, over it.
    if (webCore === null) return;
    const [keyServerId = '', keyConfigId = '', ...externalIds] =
      requestKey.split('\n');
    const ref = { serverId: keyServerId, configId: keyConfigId };
    let cancelled = false;
    const live = onlineWebCore(webCore ?? null);
    void Promise.all(
      externalIds.map(
        async (externalId): Promise<[string, boolean | undefined]> => {
          const defaults = await readProjectDefaults(externalId, await live);
          return [
            externalId,
            defaults === null
              ? undefined
              : hasMcpServerRef(defaults.defaultPluginSelections, ref),
          ];
        },
      ),
    ).then((entries) => {
      if (!cancelled)
        setResult({ key: requestKey, enabled: Object.fromEntries(entries) });
    });
    return (): void => {
      cancelled = true;
    };
  }, [requestKey, webCore]);
  const loading = result?.key !== requestKey;
  const choices = useMemo(
    (): McpWorkspaceDefaultsChoice[] =>
      workspaces.map((workspace) => ({
        id: workspace.externalId,
        name: workspace.name,
        enabled: loading ? undefined : result?.enabled[workspace.externalId],
      })),
    [loading, result, workspaces],
  );
  const markEnabled = useCallback(
    (externalId: string, enabled: boolean): void =>
      setResult((current) =>
        current === null
          ? current
          : {
              ...current,
              enabled: { ...current.enabled, [externalId]: enabled },
            },
      ),
    [],
  );
  const onAdd = useCallback(
    async (externalId: string): Promise<void> => {
      await enableMcpServerInCloudWorkspace(
        externalId,
        { serverId, configId },
        otherAccountConfigIds,
        webCore ?? null,
      );
      markEnabled(externalId, true);
    },
    [configId, markEnabled, otherAccountConfigIds, serverId, webCore],
  );
  const onRemove = useCallback(
    async (externalId: string): Promise<void> => {
      await disableMcpServerInCloudWorkspace(
        externalId,
        { serverId, configId },
        webCore ?? null,
      );
      markEnabled(externalId, false);
    },
    [configId, markEnabled, serverId, webCore],
  );
  const inAnyProject = choices.some(
    (choice): boolean => choice.enabled === true,
  );
  if (!signedIn && !inAnyProject) return null;
  return (
    <McpWorkspaceDefaultsSection
      workspaces={choices}
      loading={loading}
      onAdd={onAdd}
      onRemove={onRemove}
      testId="remote-control-mcp-panel-projects"
    />
  );
}
