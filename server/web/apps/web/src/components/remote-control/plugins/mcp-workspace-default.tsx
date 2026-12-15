'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import {
  McpAccountProjectsSection,
  type McpAccountProjectsWriter,
} from '@canopy/ui-app';
import {
  hasMcpServerRef,
  mcpAccountProjectsInScope,
  mcpAccountProjectsScopeLabel,
  mcpAccountScopeClaimRequest,
  mcpAccountScopeReleaseRequest,
  useMcpSignInPlacements,
  type McpAccountProjectInput,
  type McpAccountProjectsScopeRead,
  type McpServerSelectionRef,
} from '@canopy/ui-app/capability';
import {
  readScopeProjects,
  webCoreRequest,
  webMcpSignInPlacements,
} from '@/lib/remote-control/mcp-sign-in-placement';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { readPersistedRemoteControlTarget } from '@/components/remote-control/remote-control-selection-persistence';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { SidebarStoreContext } from '@/components/remote-control/sidebar/sidebar-context';
import {
  cloudExternalIdOf,
  cloudWorkspaceLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  fetchCloudWorkspaceDefaults,
  onlineWebCore,
  saveCloudWorkspaceDefaultsAt,
  type CloudWorkspaceDefaults,
} from '@/lib/cloud-client/cloud-workspace-defaults';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { useMcpRouteWebCore } from '@/components/use-account-recommended-connectors';

const NO_OTHER_ACCOUNTS: readonly string[] = [];
const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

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
  /** Signed out, the section shows only while a project already has it. */
  readonly signedIn: boolean;
  /**
   * The account connection being placed; "All projects" is offered only for
   * one, signed in (CAN-8553).
   */
  readonly connectionId?: string | null;
  /**
   * The person's other accounts of this connector, by configuration: adding
   * this one to a project drops them there (CAN-6229).
   */
  readonly otherAccountConfigIds?: readonly string[];
}

type CloudProjectInput =
  McpAccountProjectInput<RemoteControlChatTabPluginSelections>;

/**
 * Where a signed-in account server is on by default across the user's cloud
 * projects, in the shared Projects editor (CAN-8553). Each project's stored
 * defaults and their revision are read when this mounts and after each save,
 * so the panel never shows a stale answer from an earlier visit, and a save
 * is refused for a project changed since its read.
 */
export function CloudMcpWorkspaceDefaults({
  workspaces,
  serverRef,
  signedIn,
  connectionId = null,
  otherAccountConfigIds = NO_OTHER_ACCOUNTS,
}: CloudMcpWorkspaceDefaultsProps): JSX.Element | null {
  const { serverId, configId } = serverRef;
  const { organizations, workspaceContext } =
    useWorkspaceContextOrganizations();
  const scopeKey = serializeWorkspaceContext(workspaceContext);
  const readsScope = signedIn && connectionId !== null;
  // Keyed on identities, not the array: the rail republishes its snapshot on
  // every live update, and each read here is a request per project.
  const requestKey = workspaces
    .map((workspace) => workspace.externalId)
    .join('\n');
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    reads: Readonly<Record<string, CloudWorkspaceDefaults | null>>;
    scope: McpAccountProjectsScopeRead | null;
  } | null>(null);
  // Customize's recommendations connection (CAN-6924); REST elsewhere.
  const webCore = useMcpRouteWebCore();
  // A sign-in's claim of this connector landed: read again (CAN-8552).
  const placed = useMcpSignInPlacements(webMcpSignInPlacements)
    .filter(
      (record) =>
        record.serverKey === serverId &&
        typeof record.state !== 'string' &&
        record.state.outcome === 'placed',
    )
    .map((record) => record.attemptId)
    .join(',');
  const readKey = `${requestKey}\n${String(generation)}\n${readsScope ? scopeKey : ''}\n${placed}`;
  useEffect(() => {
    // The route's connection is opening: read once, over it.
    if (webCore === null) return;
    const externalIds = requestKey.split('\n').filter((id) => id !== '');
    let cancelled = false;
    const live = onlineWebCore(webCore ?? null);
    void Promise.all([
      Promise.all(
        externalIds.map(
          async (
            externalId,
          ): Promise<[string, CloudWorkspaceDefaults | null]> => [
            externalId,
            await readProjectDefaults(externalId, await live),
          ],
        ),
      ),
      readsScope
        ? live.then((connection) =>
            readScopeProjects(connection, serverId, scopeKey),
          )
        : null,
    ]).then(([entries, scope]) => {
      if (!cancelled)
        setResult({ key: readKey, reads: Object.fromEntries(entries), scope });
    });
    return (): void => {
      cancelled = true;
    };
  }, [readKey, readsScope, requestKey, scopeKey, serverId, webCore]);
  const loading = result?.key !== readKey;
  // The last read stays on screen while the next one runs.
  const projects = useMemo(
    (): CloudProjectInput[] =>
      result === null
        ? []
        : workspaces.map((workspace): CloudProjectInput => {
            const read = result.reads[workspace.externalId] ?? null;
            return {
              id: workspace.externalId,
              name: workspace.name,
              defaults:
                read === null || read.defaultPluginSelectionsUnreadable
                  ? null
                  : (read.defaultPluginSelections ?? EMPTY_SELECTIONS),
              revision: read?.defaultPluginSelectionsRevision ?? null,
              storedFill: undefined,
              sharedChat: false,
            };
          }),
    [result, workspaces],
  );
  const shown = useMemo(
    () => mcpAccountProjectsInScope(projects, result?.scope ?? null),
    [projects, result],
  );
  const target = useMemo(
    () => ({
      ref: { serverId, configId },
      connectionId,
      otherAccountConfigIds,
    }),
    [configId, connectionId, otherAccountConfigIds, serverId],
  );
  const writer = useMemo(
    (): McpAccountProjectsWriter<RemoteControlChatTabPluginSelections> => ({
      writeDefaults: (externalId, defaults, revision) =>
        saveCloudWorkspaceDefaultsAt(
          externalId,
          defaults,
          revision,
          webCore ?? null,
        ),
      claim: (effect) =>
        webCoreRequest(
          webCore ?? null,
          mcpAccountScopeClaimRequest(effect, true),
        ),
      release: (claimId) =>
        webCoreRequest(
          webCore ?? null,
          mcpAccountScopeReleaseRequest(serverId, scopeKey, claimId),
        ),
    }),
    [scopeKey, serverId, webCore],
  );
  // A save's reread resolves once its read is shown.
  const rereads = useRef<(() => void)[]>([]);
  useEffect(() => {
    if (loading) return;
    for (const done of rereads.current.splice(0)) done();
  }, [loading]);
  const reread = useCallback(
    (): Promise<void> =>
      new Promise((resolve) => {
        rereads.current.push(resolve);
        setGeneration((current) => current + 1);
      }),
    [],
  );
  const inAnyProject = projects.some((project) =>
    hasMcpServerRef(project.defaults, serverRef),
  );
  if (!signedIn && !inAnyProject) return null;
  return (
    <McpAccountProjectsSection
      target={target}
      projects={shown.projects}
      scope={shown.scope}
      scopeLabel={mcpAccountProjectsScopeLabel(scopeKey, organizations)}
      loading={loading}
      writer={writer}
      onSaved={reread}
      testId="remote-control-mcp-panel-projects"
    />
  );
}
