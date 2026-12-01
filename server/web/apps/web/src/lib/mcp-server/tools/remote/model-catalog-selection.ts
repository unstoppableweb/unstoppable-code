import type { ModelCatalog } from '@canopy/protocol/models';
import type { RemoteControlSessionShellState } from '@canopy/protocol/remote-control/shell';
import { projectRemoteControlAgentProject } from '@/lib/mcp-server/remotes/reads';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  projectConnectedHostModelList,
  type ConnectedHostModelListOutput,
} from '../../host-wire/discovery-catalogs';
import {
  PROJECT_NAMESPACE,
  projectRemoteProjects,
  remoteNotFound,
  selectedRemoteProjectIds,
  type RemoteReadMetadata,
} from './projection';
import { truncateReadText } from '../hosts/read-result-budget';

export const MODEL_LIST_MAX_MODELS = 200;

const MAX_MODEL_ID_CHARACTERS = 1024;
const MAX_PROVIDER_CHARACTERS = 128;
const MAX_THINKING_LEVELS = 32;
const MAX_THINKING_LEVEL_CHARACTERS = 80;

export type ModelCatalogState = Pick<
  RemoteControlSessionShellState,
  'availableModels' | 'workspaces' | 'chatSummaries' | 'standaloneChats'
>;

export type ModelCatalogCandidate = {
  localWorkspaceId: string;
  models: ModelCatalog;
};

export type ModelCatalogSelection =
  | { ok: true; models: ModelCatalog }
  | { ok: false; error: ToolError };

export type ExplicitModelProject = {
  projectId: string;
  localWorkspaceId: string;
};

function catalogMissing(): ModelCatalogSelection {
  return {
    ok: false,
    error: toolError(
      'capability_missing',
      'The available model catalog is not cached for this host yet.',
    ),
  };
}

function catalogTooLarge(): ModelCatalogSelection {
  return {
    ok: false,
    error: toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  };
}

function cachedCatalogConflict(): ModelCatalogSelection {
  return {
    ok: false,
    error: toolError(
      'failed_precondition',
      'The cached model catalogs for this project disagree. Retry after the host updates its catalog.',
      { details: { reason: 'cached_catalog_conflict' } },
    ),
  };
}

function projectScopeRequired(): ModelCatalogSelection {
  return {
    ok: false,
    error: toolError(
      'failed_precondition',
      'The cached model catalogs differ across projects. Call model_list with projectId to select a project.',
      { details: { reason: 'project_scope_required' } },
    ),
  };
}

export function modelTextFits(model: ModelCatalog[number]): boolean {
  const thinkingLevels =
    model.supportedThinkingLevels ?? model.thinkingLevels ?? [];
  return (
    model.id.length > 0 &&
    Array.from(model.id).length <= MAX_MODEL_ID_CHARACTERS &&
    model.provider.length > 0 &&
    Array.from(model.provider).length <= MAX_PROVIDER_CHARACTERS &&
    thinkingLevels.length <= MAX_THINKING_LEVELS &&
    thinkingLevels.every(
      (level) => Array.from(level).length <= MAX_THINKING_LEVEL_CHARACTERS,
    )
  );
}

export function boundModelDisplayText(models: ModelCatalog): ModelCatalog {
  return models.map((model) => ({
    ...model,
    label: truncateReadText(model.label, 160),
    ...(model.description === undefined
      ? {}
      : { description: truncateReadText(model.description, 500) }),
    ...(model.family === undefined
      ? {}
      : { family: truncateReadText(model.family, 128) }),
    ...(model.familyLabel === undefined
      ? {}
      : { familyLabel: truncateReadText(model.familyLabel, 160) }),
  }));
}

type PublicModelRow = ConnectedHostModelListOutput['items'][number];

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePublicRows(
  left: PublicModelRow,
  right: PublicModelRow,
): number {
  return (
    compareText(left.kind, right.kind) ||
    compareText(left.modelId, right.modelId) ||
    compareText(left.provider, right.provider) ||
    compareText(JSON.stringify(left), JSON.stringify(right))
  );
}

/** Compare exactly what model_list exposes, not raw cache representation. */
export function samePublicModelCatalog(
  left: ModelCatalog,
  right: ModelCatalog,
  host: string,
): boolean {
  const publicRows = (models: ModelCatalog): PublicModelRow[] =>
    projectConnectedHostModelList(
      boundModelDisplayText(models),
      host,
    ).items.sort(comparePublicRows);

  return JSON.stringify(publicRows(left)) === JSON.stringify(publicRows(right));
}

export function stateModelRows(
  state: ModelCatalogState,
): ModelCatalogCandidate[] {
  return [
    ...state.chatSummaries.flatMap((chat) =>
      chat.availableModels === undefined || chat.workspaceLocalId === undefined
        ? []
        : [
            {
              localWorkspaceId: chat.workspaceLocalId,
              models: chat.availableModels,
            },
          ],
    ),
    ...state.standaloneChats.flatMap((chat) =>
      chat.availableModels === undefined
        ? []
        : [
            {
              localWorkspaceId: chat.projectLocalId,
              models: chat.availableModels,
            },
          ],
    ),
  ];
}

async function authorizedWorkspaceIds(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  state: ModelCatalogState,
  localWorkspaceIds: readonly string[],
  metadata: RemoteReadMetadata,
): Promise<ReadonlyMap<string, string>> {
  const requestedLocalIds = new Set(localWorkspaceIds);
  const projects = state.workspaces
    .filter((workspace) => requestedLocalIds.has(workspace.localId))
    .map((workspace) => projectRemoteControlAgentProject(workspace, workspace));
  const visibleProjects = await projectRemoteProjects(
    context,
    remote,
    projects,
    metadata,
  );
  const visibleProjectIds = new Set(
    visibleProjects.map((project) => project.projectId),
  );

  // projectRemoteProjects applies the existing owner-organization and
  // selected-project policy. Minting this bounded batch maps its public IDs
  // back to local cache rows without issuing a project read for each row.
  const projectIdsByLocalId = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: projects.map((project) => project.localWorkspaceId),
  });

  const authorized = new Map<string, string>();
  for (const project of projects) {
    const projectId = projectIdsByLocalId.get(project.localWorkspaceId);
    if (projectId !== undefined && visibleProjectIds.has(projectId)) {
      authorized.set(project.localWorkspaceId, projectId);
    }
  }
  return authorized;
}

export async function selectModelCatalog(input: {
  context: ServerAuthorizedToolContext;
  remote: ResolvedRemote;
  state: ModelCatalogState;
  host: string;
  metadata: RemoteReadMetadata;
  explicitProject?: ExplicitModelProject;
}): Promise<ModelCatalogSelection> {
  const selectedProjects = selectedRemoteProjectIds(
    input.context,
    input.remote,
  );
  const restrictedOrganizationScope =
    input.context.policy.organizations.mode !== 'all' ||
    input.context.policy.organizations.overrides.length > 0 ||
    input.state.workspaces.some(
      (workspace) =>
        workspace.owner?.type === 'organization' ||
        workspace.owner?.type === 'cloud-organization',
    );
  if (
    input.explicitProject === undefined &&
    selectedProjects === null &&
    !restrictedOrganizationScope &&
    input.state.availableModels !== undefined
  ) {
    return { ok: true, models: input.state.availableModels };
  }

  const allRows = stateModelRows(input.state);
  const candidates =
    input.explicitProject === undefined
      ? allRows
      : allRows.filter(
          (row) =>
            row.localWorkspaceId === input.explicitProject?.localWorkspaceId,
        );
  const candidateLocalIds = [
    ...new Set(candidates.map((candidate) => candidate.localWorkspaceId)),
  ];
  if (candidateLocalIds.length > 1000) return catalogTooLarge();

  const localIdsToAuthorize = [
    ...candidateLocalIds,
    ...(input.explicitProject === undefined
      ? []
      : [input.explicitProject.localWorkspaceId]),
  ];
  const authorized = await authorizedWorkspaceIds(
    input.context,
    input.remote,
    input.state,
    localIdsToAuthorize,
    input.metadata,
  );

  if (input.explicitProject !== undefined) {
    const authorizedProjectId = authorized.get(
      input.explicitProject.localWorkspaceId,
    );
    if (authorizedProjectId !== input.explicitProject.projectId) {
      return remoteNotFound();
    }
  }

  const visibleCandidates = candidates.filter((candidate) =>
    authorized.has(candidate.localWorkspaceId),
  );
  if (visibleCandidates.length === 0) return catalogMissing();
  if (
    visibleCandidates.some(
      (candidate) =>
        candidate.models.length > MODEL_LIST_MAX_MODELS ||
        !candidate.models.every(modelTextFits),
    )
  ) {
    return catalogTooLarge();
  }

  const catalogsByProject = new Map<string, ModelCatalog[]>();
  for (const candidate of visibleCandidates) {
    const projectId = authorized.get(candidate.localWorkspaceId);
    if (projectId === undefined) continue;
    const projectCatalogs = catalogsByProject.get(projectId) ?? [];
    projectCatalogs.push(candidate.models);
    catalogsByProject.set(projectId, projectCatalogs);
  }

  const projectCatalogs: ModelCatalog[] = [];
  for (const catalogs of catalogsByProject.values()) {
    const first = catalogs[0];
    if (first === undefined) continue;
    if (
      catalogs.some(
        (candidate) => !samePublicModelCatalog(first, candidate, input.host),
      )
    ) {
      return input.explicitProject === undefined
        ? projectScopeRequired()
        : cachedCatalogConflict();
    }
    projectCatalogs.push(first);
  }

  const first = projectCatalogs[0];
  if (first === undefined) return catalogMissing();
  if (
    projectCatalogs.some(
      (candidate) => !samePublicModelCatalog(first, candidate, input.host),
    )
  ) {
    return projectScopeRequired();
  }
  return { ok: true, models: first };
}
