import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { McpScopeProjectsRead } from '@canopy/execution-engine/types/mcp-servers';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  McpAccountScopeRefusal,
  mcpAccountProjectsInScope,
  mcpAccountProjectsScopeLabel,
  mcpAccountScopeClaimRequest,
  mcpAccountScopeReleaseRequest,
  withMcpServerRef,
  type McpAccountProjectEffect,
  type McpAccountProjectInput,
  type McpAccountProjectsEffects,
  type McpAccountProjectsScope,
  type McpAccountProjectsTarget,
  type McpServerSelectionRef,
} from '@canopy/ui-app/capability';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { createEmptySelections } from '@/lib/pluginSelections';

export interface WorkspaceDefaultTarget {
  id: string;
  name: string;
}

/** The workspace the user is currently in, or null outside one. */
export function useWorkspaceDefaultTarget(): WorkspaceDefaultTarget | null {
  const projectId = useChatStore(
    (state): string | undefined => state.selectedWorktree?.projectId,
  );
  const name = useProjectsStore(
    (state): string | undefined =>
      state.projects.find((project): boolean => project.id === projectId)?.name,
  );
  return useMemo(
    (): WorkspaceDefaultTarget | null =>
      projectId !== undefined && name !== undefined
        ? { id: projectId, name }
        : null,
    [projectId, name],
  );
}

/**
 * Every project a server can be on by default, the current one first, as the
 * Projects editor reads it: its stored default plugins and the revision the
 * last projects load published for it, which a save sends back (CAN-8553).
 * Temporary workspaces are left out: they are not somewhere a user sets
 * defaults.
 */
export function useMcpAccountProjectInputs(): McpAccountProjectInput<ChatTabPluginSelections>[] {
  const currentId = useChatStore(
    (state): string | undefined => state.selectedWorktree?.projectId,
  );
  const projects = useProjectsStore((state) => state.projects);
  const revisions = useProjectsStore((state) => state.workspaceRevisions);
  // Another edit in this window takes its project's revision, and a stale
  // load publishes none: read once more, so the row can be saved again.
  const missing = projects
    .filter((project) => revisions?.workspaces[project.id] === undefined)
    .map((project) => project.id)
    .join('\n');
  // Each time a project's revision goes missing it gets one reload. A project
  // is forgotten once a load publishes its revision again, so the next edit
  // that takes it reloads again; a load that leaves it missing does not.
  const reloadedFor = useRef(new Set<string>());
  useEffect(() => {
    const ids = new Set(missing === '' ? [] : missing.split('\n'));
    const reloaded = reloadedFor.current;
    for (const id of reloaded) if (!ids.has(id)) reloaded.delete(id);
    if ([...ids].every((id): boolean => reloaded.has(id))) return;
    for (const id of ids) reloaded.add(id);
    void reloadMcpAccountProjects().catch(reportClientAppError);
  }, [missing]);
  return useMemo((): McpAccountProjectInput<ChatTabPluginSelections>[] => {
    const inputs = projects.flatMap(
      (project): McpAccountProjectInput<ChatTabPluginSelections>[] =>
        project.type === 'multi-repo' && project.temporary === true
          ? []
          : [
              {
                id: project.id,
                name: project.name,
                defaults:
                  project.defaultPluginSelections ?? createEmptySelections(),
                revision: revisions?.workspaces[project.id] ?? null,
                storedFill: undefined,
                sharedChat: false,
              },
            ],
    );
    const current = inputs.find((input): boolean => input.id === currentId);
    return current
      ? [current, ...inputs.filter((input): boolean => input !== current)]
      : inputs;
  }, [currentId, projects, revisions]);
}

/**
 * Saves a project's default plugins the Projects editor computed from its
 * read (CAN-8553), refused unless the project is still at `revision`. Every
 * project type saves through the workspace defaults command, which takes the
 * revision.
 */
export async function saveMcpAccountProjectDefaults(
  projectId: string,
  defaultPluginSelections: ChatTabPluginSelections,
  expectedRevision: number,
): Promise<void> {
  const workspace = useProjectsStore
    .getState()
    .projects.find((project): boolean => project.id === projectId);
  if (!workspace) throw new Error('Project not found');
  const request = { projectId, defaultPluginSelections, expectedRevision };
  if (workspace.type === 'multi-repo' || workspace.type === 'cowork')
    await window.api.saveWorkspaceDefaultPlugins(request);
  else await window.api.saveProjectDefaultPlugins(request);
}

/** Reads the projects again after the Projects editor saved. */
export async function reloadMcpAccountProjects(): Promise<void> {
  await Promise.all([
    useProjectsStore.getState().loadProjects({ silent: true }),
    useStandaloneChatStore.getState().loadChatProjects(),
  ]);
}

const workspaceDefaultsWrites = new Map<string, Promise<void>>();

/**
 * Each change reads the defaults the previous one left behind: a change
 * computed from the same stale copy would overwrite the other.
 */
function updateWorkspaceMcpDefaults(
  workspaceId: string,
  update: (current: ChatTabPluginSelections) => ChatTabPluginSelections,
): Promise<void> {
  const next = (workspaceDefaultsWrites.get(workspaceId) ?? Promise.resolve())
    .catch((): void => undefined)
    .then((): Promise<void> => writeWorkspaceMcpDefaults(workspaceId, update));
  workspaceDefaultsWrites.set(workspaceId, next);
  const settle = (): void => {
    if (workspaceDefaultsWrites.get(workspaceId) === next)
      workspaceDefaultsWrites.delete(workspaceId);
  };
  next.then(settle, settle);
  return next;
}

async function writeWorkspaceMcpDefaults(
  workspaceId: string,
  update: (current: ChatTabPluginSelections) => ChatTabPluginSelections,
): Promise<void> {
  const workspace = useProjectsStore
    .getState()
    .projects.find((project): boolean => project.id === workspaceId);
  if (!workspace) throw new Error('Project not found');
  const current = workspace.defaultPluginSelections ?? createEmptySelections();
  const defaultPluginSelections = update(current);
  if (defaultPluginSelections === current) return;
  const request = { projectId: workspaceId, defaultPluginSelections };
  if (workspace.type === 'cowork') {
    const standalone = useStandaloneChatStore.getState();
    if (standalone.chatProjects.some((project) => project.id === workspaceId))
      await standalone.updateChatProject(request);
    else await window.api.chatProject.update(request);
  } else if (workspace.type === 'multi-repo') {
    await window.api.saveWorkspaceDefaultPlugins(request);
  } else {
    await window.api.saveProjectDefaultPlugins(request);
  }
  await useProjectsStore.getState().loadProjects({ silent: true });
}

/** Adds one MCP server to a workspace's default plugins, once. */
export function addMcpServerToWorkspaceDefaults(
  workspaceId: string,
  ref: McpServerSelectionRef,
): Promise<void> {
  return updateWorkspaceMcpDefaults(workspaceId, (current) =>
    withMcpServerRef(current, ref),
  );
}

/**
 * The configurations of the person's other accounts of `ref`'s connector,
 * from the MCP index; none when they hold one account of it, or the index
 * can't be read; null until read. Adding the account to a project drops them
 * there (CAN-6229), so a save waits for them.
 */
export function useOtherAccountConfigIds(
  ref: McpServerSelectionRef | null,
): readonly string[] | null {
  const serverId = ref?.serverId;
  const configId = ref?.configId;
  const [found, setFound] = useState<{
    key: string;
    ids: readonly string[];
  } | null>(null);
  const key = `${serverId ?? ''}\n${configId ?? ''}`;
  useEffect(() => {
    if (serverId === undefined || configId === undefined) return;
    let cancelled = false;
    void window.mcpServers
      .loadIndex()
      .then((index) =>
        flattenMcpServerRows(index.servers).flatMap((row) =>
          row.scope === 'account' &&
          row.accountConnection?.serverKey === serverId &&
          row.accountConnection.configId !== configId
            ? [row.accountConnection.configId]
            : [],
        ),
      )
      .catch((error: unknown): string[] => {
        // Without the index the account is added beside the others, as before.
        reportClientAppError(error);
        return [];
      })
      .then((ids) => {
        if (!cancelled) setFound({ key, ids });
      });
    return (): void => {
      cancelled = true;
    };
  }, [configId, key, serverId]);
  return found?.key === key ? found.ids : null;
}

/** One web core request over main's relay, refused by throwing. */
async function webCoreRequest(request: {
  readonly method: string;
  readonly params: Record<string, unknown>;
}): Promise<void> {
  const reply = await window.canopyCore.invoke({
    kind: 'request',
    method: request.method,
    params: request.params,
    authority: 'web-core',
  });
  if (!reply.ok)
    throw new McpAccountScopeRefusal(reply.error.kind, reply.error.code);
}

type ProjectInput = McpAccountProjectInput<ChatTabPluginSelections>;

export interface DesktopMcpAccountProjectsScope {
  readonly projects: readonly ProjectInput[];
  readonly scope: McpAccountProjectsScope | null;
  readonly scopeLabel: string;
  /** The scope read is in flight. */
  readonly loading: boolean;
  readonly writer: McpAccountProjectsEffects<ChatTabPluginSelections>;
  /** Reads projects and the scope again; resolves once both are read. */
  readonly reload: () => Promise<void>;
}

/**
 * "All projects" for the Projects editor on this computer (CAN-8553): the
 * selected scope's projects with what each recorded for the connector's
 * claims, read from main, and the writer that saves a claim: left-out
 * projects recorded here first, then the claim on the web core. Only for a
 * signed-in account connection (`enabled`); otherwise no scope.
 */
export function useDesktopMcpAccountProjectsScope(
  target: McpAccountProjectsTarget | null,
  inputs: readonly ProjectInput[],
  enabled: boolean,
): DesktopMcpAccountProjectsScope {
  const context = useWorkspaceContextStore((store) => store.state.context);
  const organizations = useWorkspaceContextStore(
    (store) => store.state.organizations,
  );
  const scopeKey = serializeWorkspaceContext(context);
  const serverKey = target?.ref.serverId ?? null;
  const projectIds = inputs.map((input) => input.id).join('\n');
  const [generation, setGeneration] = useState(0);
  const readKey = `${serverKey ?? ''}\n${scopeKey}\n${String(generation)}\n${projectIds}`;
  const [read, setRead] = useState<{
    readonly key: string;
    readonly value: McpScopeProjectsRead | null;
  } | null>(null);
  // Set by a save: the next read refetches the account list first, and may
  // give up a refused claim's hold.
  const nextRead = useRef<{ fresh: boolean; releaseHold?: string }>({
    fresh: false,
  });
  const reloads = useRef<(() => void)[]>([]);
  useEffect(() => {
    if (!enabled || serverKey === null) return;
    let cancelled = false;
    const options = nextRead.current;
    nextRead.current = { fresh: false };
    void window.mcpServers
      .readScopeProjects({
        serverKey,
        scopeKey,
        projectIds: projectIds === '' ? [] : projectIds.split('\n'),
        ...options,
      })
      .catch((error: unknown): null => {
        reportClientAppError(error);
        return null;
      })
      .then((value) => {
        if (!cancelled) setRead({ key: readKey, value });
      });
    return (): void => {
      cancelled = true;
    };
  }, [enabled, projectIds, readKey, scopeKey, serverKey]);
  const loading = enabled && serverKey !== null && read?.key !== readKey;
  useEffect(() => {
    if (loading) return;
    for (const done of reloads.current.splice(0)) done();
  }, [loading]);
  const value = enabled ? (read?.value ?? null) : null;
  const shown = useMemo(
    () =>
      mcpAccountProjectsInScope(
        inputs,
        value === null ? null : { ...value, scopeKey },
      ),
    [inputs, scopeKey, value],
  );
  const accountId = value?.accountId ?? null;
  const reads = enabled && serverKey !== null;
  const readsNow = useRef(reads);
  readsNow.current = reads;
  const reload = useCallback(async (): Promise<void> => {
    await reloadMcpAccountProjects();
    if (!readsNow.current) return;
    await new Promise<void>((resolve) => {
      reloads.current.push(resolve);
      setGeneration((current) => current + 1);
    });
  }, []);
  const writer = useMemo(
    (): McpAccountProjectsEffects<ChatTabPluginSelections> => ({
      writeDefaults: saveMcpAccountProjectDefaults,
      claim: async (
        effect: Extract<McpAccountProjectEffect, { kind: 'claim' }>,
      ): Promise<void> => {
        if (serverKey === null || accountId === null)
          throw new McpAccountScopeRefusal('unavailable', undefined);
        const left = effect.excludedProjectIds.map((projectId) => ({
          projectId,
          storedFill: effect.excludedFills[projectId],
        }));
        await window.mcpServers.excludeScopeClaimProjects({
          accountId,
          scopeKey: effect.scopeKey,
          serverKey,
          claimId: effect.claimId,
          expectedClaimId: effect.expectedClaimId,
          projects: left,
        });
        try {
          // This computer's projects are never the cloud's.
          await webCoreRequest(mcpAccountScopeClaimRequest(effect, false));
        } catch (error) {
          nextRead.current = {
            fresh: true,
            ...(error instanceof McpAccountScopeRefusal && error.definite
              ? { releaseHold: effect.claimId }
              : {}),
          };
          throw error;
        }
        nextRead.current = { fresh: true };
      },
      release: async (claimId: string): Promise<void> => {
        if (serverKey === null)
          throw new McpAccountScopeRefusal('unavailable', undefined);
        await webCoreRequest(
          mcpAccountScopeReleaseRequest(serverKey, scopeKey, claimId),
        );
        // The rows saved next start no fill of the ended claim: stop unless
        // the fill runner now has a list without it.
        const after = await window.mcpServers.readScopeProjects({
          serverKey,
          scopeKey,
          projectIds: [],
          fresh: true,
        });
        if (after === null || after.claim?.claimId === claimId)
          throw new McpAccountScopeRefusal('unavailable', undefined);
      },
    }),
    [accountId, scopeKey, serverKey],
  );
  return {
    projects: shown.projects,
    scope: shown.scope,
    scopeLabel: mcpAccountProjectsScopeLabel(scopeKey, organizations),
    loading,
    writer,
    reload,
  };
}
