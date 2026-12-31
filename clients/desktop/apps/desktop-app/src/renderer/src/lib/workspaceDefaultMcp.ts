import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { McpScopeProjectsRead } from '@canopy/execution-engine/types/mcp-servers';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  McpAccountScopeRefusal,
  mcpAccountProjectsInScope,
  mcpAccountProjectsScopeLabel,
  mcpAccountScopeReleaseRequest,
  useMcpSignInPlacements,
  withMcpServerRef,
  type McpAccountProjectEffect,
  type McpAccountProjectInput,
  type McpAccountProjectsEffects,
  type McpAccountProjectsScope,
  type McpAccountProjectsTarget,
  type McpServerSelectionRef,
} from '@canopy/ui-app/capability';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  claimDesktopMcpScope,
  desktopMcpSignInPlacements,
  webCoreRequest,
} from './mcpSignInPlacement';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { createEmptySelections } from '@/lib/pluginSelections';

export function useMcpAccountProjectInputs(): McpAccountProjectInput<ChatTabPluginSelections>[] {
  const currentId = useChatStore(
    (state): string | undefined => state.selectedWorktree?.projectId,
  );
  const projects = useProjectsStore((state) => state.projects);
  const revisions = useProjectsStore((state) => state.workspaceRevisions);
  const missing = projects
    .filter((project) => revisions?.workspaces[project.id] === undefined)
    .map((project) => project.id)
    .join('\n');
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

export async function reloadMcpAccountProjects(): Promise<void> {
  await Promise.all([
    useProjectsStore.getState().loadProjects({ silent: true }),
    useStandaloneChatStore.getState().loadChatProjects(),
  ]);
}

const workspaceDefaultsWrites = new Map<string, Promise<void>>();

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

export function addMcpServerToWorkspaceDefaults(
  workspaceId: string,
  ref: McpServerSelectionRef,
): Promise<void> {
  return updateWorkspaceMcpDefaults(workspaceId, (current) =>
    withMcpServerRef(current, ref),
  );
}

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

type ProjectInput = McpAccountProjectInput<ChatTabPluginSelections>;

export interface DesktopMcpAccountProjectsScope {
  readonly projects: readonly ProjectInput[];
  readonly scope: McpAccountProjectsScope | null;
  readonly scopeLabel: string;
  readonly loading: boolean;
  readonly writer: McpAccountProjectsEffects<ChatTabPluginSelections>;
  readonly reload: () => Promise<void>;
}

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
  const placed = useMcpSignInPlacements(desktopMcpSignInPlacements)
    .filter(
      (record) =>
        record.serverKey === serverKey &&
        typeof record.state !== 'string' &&
        record.state.outcome === 'placed',
    )
    .map((record) => record.attemptId)
    .join(',');
  const readKey = `${serverKey ?? ''}\n${scopeKey}\n${String(generation)}\n${placed}\n${projectIds}`;
  const [read, setRead] = useState<{
    readonly key: string;
    readonly value: McpScopeProjectsRead | null;
  } | null>(null);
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
        try {
          await claimDesktopMcpScope(accountId, serverKey, effect);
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
