import type {
  WorkspaceConfigFile,
  CanopyJsonRepoEntry,
  WorkspaceRepoData,
  WorkspaceSettingsDataResponse,
} from '@canopy/desktop-shared/types';
import { overlaySourceRepos } from '@canopy/core-runtime/node/workspace/source-overlay';
import { readCanopyJson, hasManifestRepos } from './canopy-json';
import {
  readWorkspaceConfig,
  withAccountMcpRefs,
} from './workspace-persistence';
import {
  readWorkspaceSettingsInDaemon,
  resolveWorkspaceReferenceRepoPath,
} from './workspace-reference-repo';

export interface EffectiveWorkspaceConfig {
  sourceRepoPath?: string;
  manifest: WorkspaceSettingsDataResponse['manifest'];
  repos: WorkspaceRepoData[];
  scripts: WorkspaceSettingsDataResponse['localConfig']['scripts'];
  hooks?: WorkspaceSettingsDataResponse['localConfig']['hooks'];
  defaultPluginSelections: WorkspaceSettingsDataResponse['localConfig']['defaultPluginSelections'];
  suppressedRepoIds?: string[];
  suppressedManifestRepos: CanopyJsonRepoEntry[];
  unresolvedManifestRepoIds: string[];
  localConfig: WorkspaceSettingsDataResponse['localConfig'];
  alwaysShow?: boolean;
  /** Organization ownership from the local config; manifests never set it. */
  owner?: WorkspaceConfigFile['owner'];
  temporary?: boolean;
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
}

export async function readEffectiveWorkspaceConfig(
  workspaceId: string,
  /** An already-read local config, so the caller's read is the one used. */
  preReadLocalConfig?: WorkspaceConfigFile,
): Promise<EffectiveWorkspaceConfig> {
  const localConfig =
    preReadLocalConfig ?? (await readWorkspaceConfig(workspaceId));

  if (localConfig.type === 'single-repo' || !localConfig.sourceRepoPath) {
    return {
      sourceRepoPath: undefined,
      manifest: null,
      repos: localConfig.repos,
      scripts: localConfig.scripts,
      hooks: localConfig.hooks,
      defaultPluginSelections: localConfig.defaultPluginSelections,
      suppressedRepoIds: localConfig.suppressedRepoIds,
      suppressedManifestRepos: [],
      unresolvedManifestRepoIds: [],
      localConfig,
      alwaysShow: localConfig.alwaysShow,
      owner: localConfig.owner,
      temporary: localConfig.temporary === true ? true : undefined,
      temporarySourceWorkspaceIds: localConfig.temporarySourceWorkspaceIds,
      temporaryRepoIdentityKeys: localConfig.temporaryRepoIdentityKeys,
    };
  }

  const referenceRepoPath = await resolveWorkspaceReferenceRepoPath(
    localConfig.sourceRepoPath,
  );
  const manifest = await readCanopyJson(referenceRepoPath);
  if (manifest === null || !hasManifestRepos(manifest)) {
    return {
      sourceRepoPath: localConfig.sourceRepoPath,
      manifest,
      repos: localConfig.repos,
      scripts: localConfig.scripts,
      hooks: localConfig.hooks,
      defaultPluginSelections: localConfig.defaultPluginSelections,
      suppressedRepoIds: localConfig.suppressedRepoIds,
      suppressedManifestRepos: [],
      unresolvedManifestRepoIds: [],
      localConfig,
      alwaysShow: localConfig.alwaysShow,
      owner: localConfig.owner,
      temporary: localConfig.temporary === true ? true : undefined,
      temporarySourceWorkspaceIds: localConfig.temporarySourceWorkspaceIds,
      temporaryRepoIdentityKeys: localConfig.temporaryRepoIdentityKeys,
    };
  }

  const {
    repos: effectiveRepos,
    suppressedManifestRepos,
    unresolvedManifestRepoIds,
  } = overlaySourceRepos(localConfig, manifest);

  return {
    sourceRepoPath: localConfig.sourceRepoPath,
    manifest,
    repos: effectiveRepos,
    scripts: localConfig.scripts,
    hooks: localConfig.hooks,
    defaultPluginSelections: localConfig.defaultPluginSelections,
    suppressedRepoIds: localConfig.suppressedRepoIds,
    suppressedManifestRepos,
    unresolvedManifestRepoIds,
    localConfig,
    alwaysShow: localConfig.alwaysShow,
    owner: localConfig.owner,
    temporary: localConfig.temporary === true ? true : undefined,
    temporarySourceWorkspaceIds: localConfig.temporarySourceWorkspaceIds,
    temporaryRepoIdentityKeys: localConfig.temporaryRepoIdentityKeys,
  };
}

/**
 * `workspace:read-settings-data`, answered by core-daemon (CAN-9912). Main
 * only rewrites legacy `account:<id>` plugin refs in the reply, as its own
 * config read does; nothing is read in process.
 */
export async function readWorkspaceSettingsData(
  workspaceId: string,
  worktreeId?: string,
): Promise<WorkspaceSettingsDataResponse> {
  const response = (await readWorkspaceSettingsInDaemon(
    workspaceId,
    worktreeId,
  )) as unknown as WorkspaceSettingsDataResponse;
  return {
    ...response,
    localConfig: await withAccountMcpRefs(response.localConfig),
  };
}
