import {
  normalizeHookInputMap,
  type HookAction,
  type HookOverrides,
} from '@canopy/desktop-shared/hooks';
import { BRAND } from '@canopy/brand/current';
import type {
  HookSourceLayer,
  ProjectData,
  WorkspaceConfigFile,
  WorkspaceRepoData,
} from '@canopy/desktop-shared/types';
import type { CoreHookSourceLayerKey } from '@canopy/protocol/canopy-core';
import {
  resolveLayeredHookSources,
  toHookOverridesWith,
  type HookSourceLayerRead,
  type HookSourceMap,
} from '@canopy/core-runtime/node/initiated-work/hook-sources';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { readCachedCanopyJson } from './project-config-file-cache';
import {
  resolveWorkspaceRepoScripts,
  toScriptOverrides,
} from './script-resolver';
import {
  readWorkspaceCanopyManifest,
  readWorkspaceRepoLayerContext,
  type CanopyManifestReader,
  type WorkspaceRepoLayerPaths,
} from './source-layer-resolution';
import { readWorkspaceConfig } from './workspace-persistence';
import { recordOrganizationHookBindings } from './workspace-ownership';

export type ResolvedHookMap = HookSourceMap<HookAction>;

export type HookLayerRead = HookSourceLayerRead<HookAction>;

export interface WorkspaceHookResolutionPaths {
  workspaceRootPath?: string;
  repoPath?: string;
  localConfig?: WorkspaceConfigFile;
  readManifest?: CanopyManifestReader;
}

type ProjectHookSource = Pick<ProjectData, 'repoPath' | 'hooks'> &
  Partial<Pick<ProjectData, 'id' | 'owner'>>;

export async function readProjectHookLayers(
  project: ProjectHookSource,
  repoPathOverride?: string,
  readManifest: CanopyManifestReader = readCachedCanopyJson,
): Promise<HookLayerRead> {
  const repoManifest = await readManifest(repoPathOverride ?? project.repoPath);
  return {
    layers: {
      scope: 'project',
      sourceHooks: repoManifest?.hooks,
      localHooks: project.hooks,
    },
    bindLocalHooks: async () =>
      project.id === undefined || project.owner === undefined
        ? { hooks: project.hooks, owner: project.owner }
        : recordOrganizationHookBindings({
            workspaceId: project.id,
            source: 'hook_resolution',
            sourceHooks: repoManifest?.hooks,
            localHooks: project.hooks,
            owner: project.owner,
          }),
  };
}

export async function readWorkspaceRootHookLayers(
  workspaceId: string,
  paths?: WorkspaceHookResolutionPaths,
): Promise<HookLayerRead> {
  const localConfig =
    paths?.localConfig ?? (await readWorkspaceConfig(workspaceId));
  const workspaceManifest = await readWorkspaceCanopyManifest(
    localConfig,
    paths?.workspaceRootPath,
    paths?.readManifest,
  );
  return {
    layers: {
      scope: 'workspace-root',
      sourceHooks: workspaceManifest?.hooks,
      localHooks: localConfig.hooks,
    },
    bindLocalHooks: async () =>
      localConfig.owner === undefined
        ? { hooks: localConfig.hooks, owner: undefined }
        : recordOrganizationHookBindings({
            workspaceId,
            source: 'hook_resolution',
            sourceHooks: workspaceManifest?.hooks,
            localHooks: localConfig.hooks,
            owner: localConfig.owner,
          }),
  };
}

export async function readWorkspaceRepoHookLayers(
  workspaceId: string,
  repoId: string,
  paths?: WorkspaceHookResolutionPaths,
): Promise<HookLayerRead> {
  const { localConfig, repo, repoManifest, workspaceManifestRepo } =
    await readWorkspaceRepoLayerContext(workspaceId, repoId, paths);
  return {
    layers: {
      scope: 'workspace-repo',
      sourceHooks: repoManifest?.hooks,
      manifestHooks: workspaceManifestRepo?.hooks,
      localHooks: repo.hooks,
    },
    bindLocalHooks: async (resolved) =>
      localConfig.owner === undefined
        ? { hooks: repo.hooks, owner: undefined }
        : recordOrganizationHookBindings({
            workspaceId,
            repoId,
            source: 'hook_resolution',
            sourceHooks: toHookOverrides(resolved),
            localHooks: repo.hooks,
            owner: localConfig.owner,
          }),
  };
}

function resolveHookLayerRead(read: HookLayerRead): Promise<ResolvedHookMap> {
  return resolveLayeredHookSources(read.layers, read.bindLocalHooks);
}

export async function resolveProjectHooks(
  project: ProjectHookSource,
  repoPathOverride?: string,
  readManifest?: CanopyManifestReader,
): Promise<ResolvedHookMap> {
  return resolveHookLayerRead(
    await readProjectHookLayers(project, repoPathOverride, readManifest),
  );
}

export async function resolveWorkspaceRootHooks(
  workspaceId: string,
  paths?: WorkspaceHookResolutionPaths,
): Promise<ResolvedHookMap> {
  return resolveHookLayerRead(
    await readWorkspaceRootHookLayers(workspaceId, paths),
  );
}

export async function resolveWorkspaceRepoHooks(
  workspaceId: string,
  repoId: string,
  paths?: WorkspaceHookResolutionPaths,
): Promise<ResolvedHookMap> {
  return resolveHookLayerRead(
    await readWorkspaceRepoHookLayers(workspaceId, repoId, paths),
  );
}

export function getResolvedHookActions(
  resolved: ResolvedHookMap,
  triggerName: string,
): HookAction[] | null {
  const field = resolved[triggerName];
  return Array.isArray(field?.actions) ? field.actions : null;
}

export function toHookOverrides(
  resolved: ResolvedHookMap,
): HookOverrides | undefined {
  return toHookOverridesWith(resolved, normalizeHookInputMap);
}

const HOOK_SOURCE_LAYER_LABELS: Record<CoreHookSourceLayerKey, string> = {
  'local-override': `${BRAND.displayName} Local Override`,
  'workspace-manifest': 'canopy.json (project manifest)',
  'repo-canopy': 'canopy.json',
  'workspace-hook': 'canopy.json (project)',
};

export function labelHookSourceLayers(
  layers: ReadonlyArray<{
    sourceKey: CoreHookSourceLayerKey;
    actions: HookAction[] | null;
    status: HookSourceLayer['status'];
  }>,
): HookSourceLayer[] {
  return layers.map((layer) => ({
    sourceKey: layer.sourceKey,
    sourceLabel: HOOK_SOURCE_LAYER_LABELS[layer.sourceKey],
    actions: layer.actions,
    status: layer.status,
  }));
}

export async function resolveWorkspaceRepoDataHooks(
  workspaceId: string,
  repo: WorkspaceRepoData,
  paths?: WorkspaceRepoLayerPaths,
): Promise<WorkspaceRepoData> {
  const [resolvedScripts, resolvedHooks] = await settleAll([
    resolveWorkspaceRepoScripts(workspaceId, repo.id, paths),
    resolveWorkspaceRepoHooks(workspaceId, repo.id, paths),
  ]);

  return {
    ...repo,
    effectiveScripts: toScriptOverrides(resolvedScripts),
    effectiveHooks: toHookOverrides(resolvedHooks),
  };
}
