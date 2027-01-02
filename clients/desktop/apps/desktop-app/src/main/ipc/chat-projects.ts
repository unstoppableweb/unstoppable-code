import { ConfirmedRepositoriesSchema } from '@canopy/protocol/remote-control/shell/project-deletion-discard-schemas';
import { revealCoworkFolderLocation } from '../lib/cowork-folder-location';
import { shell } from 'electron';
import type {
  CanopyCallerDescriptor,
  CoworkFolderStatus,
  CoworkUnstartedSend,
} from '@canopy/protocol/canopy-core';
import {
  assertCoworkWorkspaceRootPresent,
  withCoworkWrite,
} from '../lib/cowork-folder-guard';
import type { ShareOperationResult } from '@canopy/protocol/sharing';
import {
  toShareOperationResult,
  withShareStage,
} from '../sharing/share-operation-result';
import { randomUUID } from 'node:crypto';
import { isChatTabPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  IPC_CHANNELS,
  type ChatProjectClaudeMdRequest,
  type ChatProjectClaudeMdResponse,
  type SaveChatProjectClaudeMdResult,
  type ChatProjectData,
  type ChatProjectListResponse,
  type CreateChatProjectRequest,
  type CreateChatProjectResponse,
  type CreateChatProjectFromTemplateRequest,
  type CreateChatProjectFromTemplateResponse,
  type CreateOrgCoworkProjectRequest,
  type CreateOrgCoworkProjectResult,
  type ChatProjectTemplateShareInfo,
  type ChatProjectTemplateDocumentRequest,
  type ChatProjectTemplateDocumentResult,
  type ChatProjectTemplateShareRequest,
  type ChatProjectTemplatePackageAnalyzeRequest,
  type ChatProjectTemplatePackageCommitRequest,
  type ChatProjectTemplatePackageReadinessRequest,
  type ChatProjectTemplateShareRevokeRequest,
  type DeleteChatProjectRequest,
  type DesktopBlueprintCatalogResponse,
  type SaveChatProjectClaudeMdRequest,
  type UpdateChatProjectRequest,
} from '@canopy/desktop-shared/types';
import {
  loadChatProjectInstructions,
  saveChatProjectInstructions,
} from '../lib/chat-project-instructions';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  projectedWorkspaceMetadataCommands,
  type ProjectedWorkspaceMetadataCommands,
} from '../canopy-runtime/workspace-metadata-dispatch';
import {
  projectedWorkspaceGuardedCommands,
  type ProjectedWorkspaceGuardedCommands,
} from '../canopy-runtime/workspace-guarded-dispatch';
import { admitCoworkSaveRequest } from '../lib/cowork-workspace-records';
import {
  projectedWorkspaceLifecycleCommands,
  type ProjectedWorkspaceLifecycleCommands,
} from '../canopy-runtime/workspace-lifecycle-dispatch';
import type { DesktopIpcCallerResolver } from './file-tree';
import {
  createCoworkWorkspace,
  createCoworkWorkspaceFromBlueprint,
  createCoworkWorkspaceFromTemplate,
  findCoworkWorkspaceTemplateInstall,
  completeDaemonCoworkCreate,
  listCoworkWorkspacesAsChatProjects,
  completeCoworkWorkspaceTemplateInstall,
  clearCoworkWorkspaceTemplateShare,
  setCoworkWorkspaceTemplateShareMetadata,
  setCoworkWorkspaceTemplatePublicationKey,
} from '../lib/cowork-workspace-crud';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { partlySaved } from '../lib/daemon-workspace-metadata-route';
import { deleteWorkspace } from '../lib/workspace-deletion';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { getCoworkWorkspaceRootDir } from '../lib/paths';
import { validateId } from '../lib/validation';
import { recordStandaloneProjectCrudTelemetry } from '../lib/desktop-telemetry';
import { registerIpcHandler } from './register';
import { getObservabilityService } from '../observability';
import { describeErrorForAppDiagnostic } from '../observability/app-diagnostic-privacy';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import {
  ensureOrgDefaultCoworkWorkspace,
  getOrgDefaultCoworkEligibility,
} from '../lib/org-cowork-binding-deps';
import {
  type SharedWorkspaceTemplateDocument,
  type ListWorkspaceTemplateSharesResponse,
  type ListWorkspaceTemplateSharesRequest,
  serializeSharedWorkspaceTemplateForHash,
  validateSharedWorkspaceTemplateDocument,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  workspaceTemplateSharePath,
} from '@canopy/protocol';
import {
  installDesktopWorkspaceTemplateCapabilityPackages,
  resolveDesktopWorkspaceTemplate,
} from '../plugins/workspace-template-import';
import {
  createWorkspaceTemplateShare,
  getWorkspaceTemplateShareSnapshot,
  listWorkspaceTemplateShares,
  republishWorkspaceTemplateShare,
  revokeWorkspaceTemplateShare,
} from '../canopy-cloud/workspace-template-client';
import {
  buildDesktopWorkspaceTemplateDocument,
  withReviewedTemplatePins,
  workspaceTemplateShareUpToDate,
  workspaceTemplateModelRequirements,
} from '../plugins/workspace-template-authoring';
import { serializeChatProjectOperation } from '../lib/chat-project-operation-queue';
import {
  admitCoworkCreate,
  coworkCreatesClosedError,
  routeCoworkCreate,
  validateCoworkCreateRequest,
  type CoworkCreateAdmission,
} from '../lib/daemon-worktree-settings-route';
import {
  listBlueprintsInDaemon,
  listSharedTemplatesInDaemon,
  refreshBlueprintsInDaemon,
} from '../lib/daemon-blueprint-catalog-route';
import { resolveCuratedBlueprintSeed } from '../lib/curated-blueprint-seed';
import { getOrgCoworkCreator } from '../lib/org-cowork-create-deps';
import { reportShareHandoffEvent } from '../canopy-cloud/share-handoff-events';
import {
  analyzeSubjectPackageOnDaemon,
  beginSubjectPackageAnalysis,
} from '../pipelines/subject-package-analysis';
import {
  cancelPackageAnalysisInDaemon,
  commitPackageAnalysisInDaemon,
} from '../lib/daemon-package-analysis-route';
import { packageShareFailure } from '../lib/daemon-package-analysis-error';
import { reviewTemplatePackagesInDaemon } from '../lib/daemon-pipeline-package-route';
import { observeTemplatePackageProbes } from '../pipelines/pipeline-package-service';
import type {
  PipelinePackageAnalysisSummary,
  PipelinePackageReadiness,
} from '@canopy/execution-engine/types/pipeline';

function isRemoteNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    error.status === 404
  );
}

type ChatProjectListStep = 'sidebar_read' | 'default_provision';

const recordedChatProjectListFailures = new Set<string>();
const MAX_RECORDED_CHAT_PROJECT_LIST_FAILURES = 20;

function recordChatProjectListFailed(
  step: ChatProjectListStep,
  thrown: unknown,
): void {
  try {
    const error = describeErrorForAppDiagnostic(thrown);
    const key = `${step}\n${error.split('\n', 1)[0]}`;
    if (
      recordedChatProjectListFailures.has(key) ||
      recordedChatProjectListFailures.size >=
        MAX_RECORDED_CHAT_PROJECT_LIST_FAILURES
    )
      return;
    recordedChatProjectListFailures.add(key);
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'chat_project_list_failed',
      reason: step,
      error,
    });
  } catch {}
}

export async function listChatProjects(): Promise<ChatProjectListResponse> {
  let step: ChatProjectListStep = 'sidebar_read';
  try {
    const snapshot = await readAllSidebarItemsSnapshot({
      persistRemovalCleanup: false,
    });
    step = 'default_provision';
    return { projects: await listCoworkWorkspacesAsChatProjects(snapshot) };
  } catch (error) {
    recordChatProjectListFailed(step, error);
    throw error;
  }
}

async function requireChatProject(
  projectId: string,
  provisionDefaults = true,
): Promise<ChatProjectData> {
  validateId(projectId, 'projectId');
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const projects = await listCoworkWorkspacesAsChatProjects(undefined, {
    provisionDefaults,
  });
  const project = projects.find((entry) => entry.id === workspaceId);
  if (!project) {
    throw new Error('Chat project not found');
  }
  return project;
}

async function createTemplateCoworkProject(
  name: string,
  caller: CanopyCallerDescriptor,
  admission: CoworkCreateAdmission,
): Promise<ChatProjectData> {
  if (admission.signal.aborted) throw coworkCreatesClosedError();
  const routed = await routeCoworkCreate(
    name,
    caller,
    completeDaemonCoworkCreate,
    { admission },
  );
  if (routed === null && admission.signal.aborted)
    throw coworkCreatesClosedError();
  const project =
    routed?.created ??
    (await createCoworkWorkspace(name, undefined, admission.signal));
  if (admission.signal.aborted) throw coworkCreatesClosedError();
  return project;
}

async function createChatProject(
  req: CreateChatProjectRequest,
  caller: CanopyCallerDescriptor,
  admission: CoworkCreateAdmission,
): Promise<CreateChatProjectResponse> {
  if (admission.signal.aborted) {
    throw coworkCreatesClosedError();
  }
  const routed = await routeCoworkCreate(
    req.name,
    caller,
    completeDaemonCoworkCreate,
    {
      ...(req.submissionId !== undefined && { submissionId: req.submissionId }),
      admission,
    },
  );
  if (routed === null && admission.signal.aborted) {
    throw coworkCreatesClosedError();
  }
  const project =
    routed?.created ??
    (await createCoworkWorkspace(req.name, undefined, admission.signal));
  if (admission.signal.aborted) {
    throw coworkCreatesClosedError();
  }
  recordStandaloneProjectCrudTelemetry({
    action: 'create',
    projectId: project.id,
  });
  return { project };
}

async function updateChatProject(
  req: UpdateChatProjectRequest,
  commands: Pick<
    ProjectedWorkspaceMetadataCommands,
    'admitCoworkPresentation'
  > &
    Pick<
      ProjectedWorkspaceGuardedCommands,
      'updateCoworkSettings' | 'admitCoworkDefaultPlugins'
    >,
): Promise<void> {
  const workspaceId = resolveCoworkWorkspaceId(req.projectId);
  admitCoworkSaveRequest({ ...req, projectId: workspaceId });
  const { name, color, alwaysShow, defaultPluginSelections } = req;
  const settings = {
    description: req.description,
    defaultModel: req.defaultModel,
    defaultPresetId: req.defaultPresetId,
    presets: req.presets,
    archiveRetentionDays: req.archiveRetentionDays,
    autoArchiveDays: req.autoArchiveDays,
    starterPrompts: req.starterPrompts,
    startPage: req.startPage,
  };
  const presentation = {
    ...(name !== undefined && { name }),
    ...(color !== undefined && { color }),
    ...(alwaysShow !== undefined && { alwaysShow }),
  };
  const hasPresentation = Object.keys(presentation).length > 0;
  const parts: (() => Promise<unknown>)[] = [];
  if (
    Object.values(settings).some((value) => value !== undefined) ||
    (!hasPresentation && defaultPluginSelections === undefined)
  )
    parts.push(() =>
      commands.updateCoworkSettings({ projectId: workspaceId, ...settings }),
    );
  if (hasPresentation)
    parts.push(
      commands.admitCoworkPresentation({ workspaceId, patch: presentation }),
    );
  if (defaultPluginSelections !== undefined)
    parts.push(
      commands.admitCoworkDefaultPlugins({
        workspaceId,
        defaultPluginSelections,
      }),
    );
  for (const [at, part] of parts.entries()) {
    try {
      await part();
    } catch (error) {
      throw at === 0 ? error : partlySaved(error);
    }
  }
  recordStandaloneProjectCrudTelemetry({
    action: 'update',
    projectId: workspaceId,
  });
}

async function deleteChatProject(
  req: DeleteChatProjectRequest,
  lifecycle: Pick<ProjectedWorkspaceLifecycleCommands, 'deleteWorkspace'>,
  assertCanRemove: (() => void) | undefined,
): Promise<void> {
  validateId(req.projectId, 'projectId');
  if (req.chatDisposition !== 'move' && req.chatDisposition !== 'delete') {
    throw new Error('Invalid chatDisposition');
  }
  const confirmedRepositories = ConfirmedRepositoriesSchema.optional().parse(
    req.confirmedRepositories,
  );

  const workspaceId = req.projectId;
  await lifecycle.deleteWorkspace({ workspaceId }, () =>
    deleteWorkspace({
      workspaceId,
      source: 'chat_project_delete',
      coworkProject: true,
      ...(confirmedRepositories && { confirmedRepositories }),
      ...(assertCanRemove && { assertCanRemove }),
    }),
  );
  recordStandaloneProjectCrudTelemetry({
    action: 'delete',
    projectId: workspaceId,
    chatDisposition: req.chatDisposition,
  });
}

export async function loadChatProjectClaudeMd(
  projectId: string,
): Promise<ChatProjectClaudeMdResponse> {
  await requireChatProject(projectId, false);
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  return loadChatProjectInstructions(getCoworkWorkspaceRootDir(workspaceId));
}

async function saveChatProjectClaudeMd(
  req: SaveChatProjectClaudeMdRequest,
): Promise<SaveChatProjectClaudeMdResult> {
  const project = await requireChatProject(req.projectId, false);
  const workspaceId = resolveCoworkWorkspaceId(project.id);
  await assertCoworkWorkspaceRootPresent(workspaceId);
  return withCoworkWrite(workspaceId, () =>
    saveChatProjectInstructions(getCoworkWorkspaceRootDir(workspaceId), req),
  );
}

function validatedTemplateShareRequest(
  req: ChatProjectTemplateShareRequest,
): SharedWorkspaceTemplateDocument {
  const parsed = validateSharedWorkspaceTemplateDocument(req.document);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.document;
}

async function getChatProjectTemplateShare(
  req: ChatProjectTemplateShareRequest,
): Promise<ChatProjectTemplateShareInfo | null> {
  const document = validatedTemplateShareRequest(req);
  return serializeChatProjectOperation(async () => {
    const project = await requireChatProject(req.projectId);
    if (
      project.sharedTemplateExternalId === undefined ||
      project.sharedTemplateContentHash === undefined
    ) {
      return null;
    }
    const externalId = project.sharedTemplateExternalId;
    let snapshot;
    let summary;
    let pinsUnreadable = false;
    try {
      [snapshot, summary] = await Promise.all([
        getWorkspaceTemplateShareSnapshot(externalId, undefined, {
          readPluginPins: true,
        }).catch(async (error: unknown) => {
          if (!isRemoteNotFound(error)) throw error;
          const reader1 = await getWorkspaceTemplateShareSnapshot(externalId);
          pinsUnreadable = true;
          return reader1;
        }),
        listWorkspaceTemplateShares().then((result) =>
          result.shares.find(
            (candidate) => candidate.externalId === externalId,
          ),
        ),
      ]);
    } catch (error) {
      if (!isRemoteNotFound(error)) throw error;
      await clearCoworkWorkspaceTemplateShare(project.id, 'template_share_get');
      return null;
    }
    return {
      externalId,
      sharePath: workspaceTemplateSharePath(externalId),
      pinnedContentHash: project.sharedTemplateContentHash,
      upToDate:
        !pinsUnreadable &&
        (await workspaceTemplateShareUpToDate(
          snapshot,
          project.sharedTemplateContentHash,
          document,
        )),
      ...(summary ? { audience: summary.audience, owner: summary.owner } : {}),
    };
  });
}

async function publishChatProjectTemplateShare(
  req: ChatProjectTemplateShareRequest,
): Promise<ChatProjectTemplateShareInfo> {
  const document = await withShareStage('access', () =>
    Promise.resolve()
      .then(() => validatedTemplateShareRequest(req))
      .then((reviewed) =>
        withReviewedTemplatePins(reviewed).catch(() => reviewed),
      ),
  );
  return serializeChatProjectOperation(async () => {
    const project = await withShareStage('access', () =>
      requireChatProject(req.projectId),
    );
    const existingExternalId = project.sharedTemplateExternalId;
    const publicationKey = project.sharedTemplatePublicationKey ?? randomUUID();
    if (
      existingExternalId === undefined &&
      project.sharedTemplatePublicationKey === undefined
    ) {
      await setCoworkWorkspaceTemplatePublicationKey(
        project.id,
        publicationKey,
      );
    }
    let published: Omit<ChatProjectTemplateShareInfo, 'upToDate'>;
    const packageInput = {
      ...(req.audience !== undefined ? { audience: req.audience } : {}),
      ...(req.teamId !== undefined ? { teamId: req.teamId } : {}),
      ...(req.organizationId !== undefined
        ? { organizationId: req.organizationId }
        : {}),
      ...(req.capabilityPackage !== undefined
        ? { capabilityPackage: req.capabilityPackage }
        : {}),
      ...(req.committedPackageUploadId !== undefined
        ? { committedPackageUploadId: req.committedPackageUploadId }
        : {}),
    };
    const hasShareOptions = Object.keys(packageInput).length > 0;
    if (existingExternalId === undefined) {
      published = hasShareOptions
        ? await createWorkspaceTemplateShare(
            document,
            publicationKey,
            packageInput,
          )
        : await createWorkspaceTemplateShare(document, publicationKey);
    } else {
      try {
        published = {
          externalId: existingExternalId,
          sharePath: workspaceTemplateSharePath(existingExternalId),
          ...(hasShareOptions
            ? await republishWorkspaceTemplateShare(
                existingExternalId,
                document,
                packageInput,
              )
            : await republishWorkspaceTemplateShare(
                existingExternalId,
                document,
              )),
        };
      } catch (error) {
        if (!isRemoteNotFound(error)) throw error;
        await clearCoworkWorkspaceTemplateShare(
          project.id,
          'template_share_publish',
        );
        await setCoworkWorkspaceTemplatePublicationKey(
          project.id,
          publicationKey,
        );
        published = hasShareOptions
          ? await createWorkspaceTemplateShare(
              document,
              publicationKey,
              packageInput,
            )
          : await createWorkspaceTemplateShare(document, publicationKey);
      }
    }
    await setCoworkWorkspaceTemplateShareMetadata(project.id, {
      externalId: published.externalId,
      pinnedContentHash: published.pinnedContentHash,
    });
    const summary = (await listWorkspaceTemplateShares()).shares.find(
      (candidate) => candidate.externalId === published.externalId,
    );
    return {
      ...published,
      upToDate: true,
      ...(summary ? { audience: summary.audience, owner: summary.owner } : {}),
    };
  });
}

async function revokeChatProjectTemplateShare(
  req: ChatProjectTemplateShareRevokeRequest,
): Promise<void> {
  return serializeChatProjectOperation(async () => {
    const project = await requireChatProject(req.projectId);
    if (project.sharedTemplateExternalId !== undefined) {
      try {
        await revokeWorkspaceTemplateShare(project.sharedTemplateExternalId);
      } catch (error) {
        if (!isRemoteNotFound(error)) throw error;
      }
    }
    await clearCoworkWorkspaceTemplateShare(
      project.id,
      'template_share_revoke',
    );
  });
}

export function registerChatProjectHandlers(runtime: {
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction' | 'query'>;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  registerIpcHandler<[CoworkUnstartedSend], void>(
    IPC_CHANNELS.chatProjectRollbackUnstartedSend,
    async (event, req) => {
      const caller = runtime.resolveCaller(event);
      await runtime.dispatcher.instruction(
        'core.workspace.cowork.send.rollback',
        req,
        { caller: { ...caller, grants: ['core.workspace.write'] } },
      );
    },
  );
  registerIpcHandler<[{ projectId: string }], CoworkFolderStatus>(
    IPC_CHANNELS.chatProjectCheckFolder,
    async (event, req) => {
      validateId(req.projectId, 'projectId');
      const caller = runtime.resolveCaller(event);
      return runtime.dispatcher.query(
        'core.workspace.cowork.folder.check',
        { workspaceId: req.projectId },
        {
          caller: { ...caller, grants: ['core.workspace.read'] },
        },
      );
    },
  );
  registerIpcHandler<[{ projectId: string }], void>(
    IPC_CHANNELS.chatProjectRevealFolderLocation,
    async (_event, req) =>
      revealCoworkFolderLocation(req.projectId, (path) => shell.openPath(path)),
  );

  registerIpcHandler<[], ChatProjectListResponse>(
    IPC_CHANNELS.chatProjectList,
    async () => listChatProjects(),
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.chatProjectEnsureOrgDefaultCowork,
    async (_event, organizationId) => {
      await ensureOrgDefaultCoworkWorkspace(organizationId);
    },
  );
  registerIpcHandler<[string], 'eligible' | 'ineligible'>(
    IPC_CHANNELS.chatProjectGetOrgDefaultCoworkEligibility,
    async (_event, organizationId) =>
      getOrgDefaultCoworkEligibility(organizationId),
  );

  registerIpcHandler<[], DesktopBlueprintCatalogResponse>(
    IPC_CHANNELS.chatProjectBlueprintsList,
    async () => {
      const { blueprints, available } = await listBlueprintsInDaemon();
      return { blueprints, available };
    },
  );

  registerIpcHandler<
    [ListWorkspaceTemplateSharesRequest?],
    ListWorkspaceTemplateSharesResponse
  >(IPC_CHANNELS.chatProjectSharedTemplatesList, async (_event, request) =>
    listSharedTemplatesInDaemon(request),
  );

  registerIpcHandler<[], DesktopBlueprintCatalogResponse>(
    IPC_CHANNELS.chatProjectBlueprintsRefresh,
    async () => refreshBlueprintsInDaemon(),
  );

  registerIpcHandler<
    [CreateOrgCoworkProjectRequest],
    CreateOrgCoworkProjectResult
  >(IPC_CHANNELS.chatProjectCreateOrgCowork, async (_event, req) => {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (
      !req ||
      typeof req.organizationId !== 'string' ||
      !uuid.test(req.organizationId) ||
      typeof req.name !== 'string' ||
      (req.folderPath !== undefined && typeof req.folderPath !== 'string') ||
      (req.organizationProjectId !== undefined &&
        (typeof req.organizationProjectId !== 'string' ||
          !uuid.test(req.organizationProjectId))) ||
      (req.blueprint !== undefined &&
        (typeof req.blueprint !== 'object' ||
          req.blueprint === null ||
          typeof req.blueprint.externalId !== 'string' ||
          !uuid.test(req.blueprint.externalId) ||
          typeof req.blueprint.contentHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(req.blueprint.contentHash)))
    ) {
      throw new Error('Invalid organization Cowork project request');
    }
    return getOrgCoworkCreator().create(req);
  });

  registerIpcHandler<[CreateChatProjectRequest], CreateChatProjectResponse>(
    IPC_CHANNELS.chatProjectCreate,
    async (event, req) => {
      validateCoworkCreateRequest(req);
      const caller = runtime.resolveCaller(event);
      return admitCoworkCreate((admission) =>
        serializeChatProjectOperation(() =>
          createChatProject(req, caller, admission),
        ),
      );
    },
  );

  registerIpcHandler<
    [CreateChatProjectFromTemplateRequest],
    CreateChatProjectFromTemplateResponse
  >(IPC_CHANNELS.chatProjectCreateFromTemplate, async (event, req) => {
    if (
      typeof req.sourceTemplate?.externalId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        req.sourceTemplate.externalId,
      ) ||
      typeof req.sourceTemplate.contentHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(req.sourceTemplate.contentHash)
    ) {
      throw new Error('Invalid workspace template source identity');
    }
    const sharedSnapshot =
      req.seed === 'shared'
        ? await getWorkspaceTemplateShareSnapshot(
            req.sourceTemplate.externalId,
            req.sourceTemplate.contentHash,
            { readPluginPins: true },
          )
        : null;
    const parsed = sharedSnapshot
      ? validateSharedWorkspaceTemplateDocument(sharedSnapshot.template, {
          keepPluginPins: true,
        })
      : validateSharedWorkspaceTemplateDocument(req.template);
    if (!parsed.ok) throw new Error(parsed.error);
    const sourceTemplate = sharedSnapshot
      ? {
          externalId: sharedSnapshot.externalId,
          contentHash: sharedSnapshot.contentHash,
          ...(sharedSnapshot.package
            ? { package: sharedSnapshot.package }
            : {}),
          ...(sharedSnapshot.skillPackages
            ? { skillPackages: sharedSnapshot.skillPackages }
            : {}),
        }
      : req.sourceTemplate;
    const caller = runtime.resolveCaller(event);
    return admitCoworkCreate((admission) =>
      serializeChatProjectOperation(async () => {
        const create = (name: string): Promise<ChatProjectData> =>
          createTemplateCoworkProject(name, caller, admission);
        if (req.curated === true || req.seed === 'curated') {
          const resolved = await resolveCuratedBlueprintSeed(sourceTemplate);
          const verifiedBlueprint = resolved.blueprint;
          const project = await createCoworkWorkspaceFromBlueprint(
            verifiedBlueprint.document,
            resolved.selections,
            sourceTemplate,
            { create, ...(req.name !== undefined ? { name: req.name } : {}) },
          );
          recordStandaloneProjectCrudTelemetry({
            action: 'create',
            projectId: project.id,
          });
          void reportShareHandoffEvent({
            entity: 'workspace',
            externalId: verifiedBlueprint.externalId,
            eventType: 'INSTALLED',
          });
          return { project, unresolvedRefs: resolved.unresolvedRefs };
        }
        const existingInstall = await findCoworkWorkspaceTemplateInstall(
          sourceTemplate.externalId,
        );
        const hasCapabilityPackages =
          sourceTemplate.package !== undefined ||
          (sourceTemplate.skillPackages?.length ?? 0) > 0;
        if (
          existingInstall?.installedFromTemplateContentHash !== undefined &&
          !hasCapabilityPackages
        ) {
          return { project: existingInstall, unresolvedRefs: [] };
        }
        const resolved = await resolveDesktopWorkspaceTemplate(parsed.document);
        let project = await createCoworkWorkspaceFromTemplate(
          parsed.document,
          resolved.selections,
          sourceTemplate,
          {
            create,
            deferInstallCompletion: hasCapabilityPackages,
            ...(req.seed === 'shared' && req.name !== undefined
              ? { name: req.name }
              : {}),
          },
        );
        let unmetPackageRequirements: string[] = [];
        if (hasCapabilityPackages) {
          const installedCapabilities =
            await installDesktopWorkspaceTemplateCapabilityPackages({
              projectId: project.id,
              externalId: sourceTemplate.externalId,
              contentHash: sourceTemplate.contentHash,
              ...(sourceTemplate.package
                ? { package: sourceTemplate.package }
                : {}),
              ...(sourceTemplate.skillPackages
                ? { skillPackages: sourceTemplate.skillPackages }
                : {}),
            });
          const selections = {
            ...resolved.selections,
            skillRefs: Array.from(
              new Map(
                [
                  ...resolved.selections.skillRefs,
                  ...installedCapabilities.skillRefs,
                ].map((ref) => [`${ref.sourceId}/${ref.skillName}`, ref]),
              ).values(),
            ),
            mcpServerRefs: Array.from(
              new Map(
                [
                  ...(resolved.selections.mcpServerRefs ?? []),
                  ...installedCapabilities.mcpServerRefs,
                ].map((ref) => [`${ref.serverId}/${ref.configId}`, ref]),
              ).values(),
            ),
          };
          await completeCoworkWorkspaceTemplateInstall(
            project.id,
            sourceTemplate,
            selections,
          );
          project = {
            ...project,
            defaultPluginSelections: selections,
            installedFromTemplateContentHash: sourceTemplate.contentHash,
          };
          unmetPackageRequirements =
            installedCapabilities.unmetRequirements.map(
              (requirement) => requirement.displayName,
            );
        }
        recordStandaloneProjectCrudTelemetry({
          action: 'create',
          projectId: project.id,
        });
        return {
          project,
          unresolvedRefs: [
            ...resolved.unresolvedRefs,
            ...unmetPackageRequirements,
          ],
        };
      }),
    );
  });

  registerIpcHandler<
    [ChatProjectTemplateDocumentRequest],
    ChatProjectTemplateDocumentResult
  >(IPC_CHANNELS.chatProjectTemplateBuild, async (_event, req) => {
    return serializeChatProjectOperation(async () => {
      const project = await requireChatProject(req.projectId);
      if (
        typeof req.draft?.name !== 'string' ||
        typeof req.draft.description !== 'string' ||
        (req.draft.color !== undefined &&
          typeof req.draft.color !== 'string') ||
        typeof req.draft.instructions !== 'string' ||
        !isChatTabPluginSelections(req.draft.defaultPluginSelections)
      ) {
        throw new Error('Invalid workspace template draft');
      }
      return buildDesktopWorkspaceTemplateDocument(
        {
          ...project,
          name: req.draft.name,
          description: req.draft.description,
          color: req.draft.color,
          defaultPluginSelections: req.draft.defaultPluginSelections,
        },
        req.draft.instructions,
      );
    });
  });

  registerIpcHandler<
    [ChatProjectTemplateShareRequest],
    ChatProjectTemplateShareInfo | null
  >(IPC_CHANNELS.chatProjectTemplateShareGet, async (_event, req) =>
    getChatProjectTemplateShare(req),
  );

  registerIpcHandler<
    [ChatProjectTemplateShareRequest],
    ShareOperationResult<ChatProjectTemplateShareInfo>
  >(IPC_CHANNELS.chatProjectTemplateSharePublish, (_event, req) =>
    toShareOperationResult(() => publishChatProjectTemplateShare(req)),
  );
  registerIpcHandler<
    [ChatProjectTemplatePackageAnalyzeRequest],
    PipelinePackageAnalysisSummary
  >(IPC_CHANNELS.chatProjectTemplatePackageAnalyze, async (_event, req) => {
    const order = beginSubjectPackageAnalysis();
    const project = await requireChatProject(req.projectId);
    const document = validatedTemplateShareRequest({
      projectId: req.projectId,
      document: req.document,
    });
    return analyzeSubjectPackageOnDaemon({
      order,
      subject: { kind: 'blueprint', id: project.id },
      mode: 'package',
      rawContent: serializeSharedWorkspaceTemplateForHash(document),
      selections: project.defaultPluginSelections ?? {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
      },
      environmentRequirements: workspaceTemplateModelRequirements(
        project.defaultModel,
      ),
      dismissedInvocations: req.dismissedInvocations,
    });
  });
  registerIpcHandler(
    IPC_CHANNELS.chatProjectTemplatePackageCancelAnalysis,
    async (_event, analysisId: string) => {
      await cancelPackageAnalysisInDaemon({ analysisId });
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.chatProjectTemplatePackageCommit,
    (_event, req: ChatProjectTemplatePackageCommitRequest) =>
      toShareOperationResult(async () => {
        try {
          return await commitPackageAnalysisInDaemon({
            analysisId: req.analysisId,
            selectedOptionalResourceIds: req.selectedOptionalResourceIds,
          });
        } catch (error) {
          packageShareFailure(
            error,
            `Couldn't share the ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} because the upload was interrupted. Try again.`,
          );
        }
      }, 'prepare'),
  );
  registerIpcHandler<
    [ChatProjectTemplatePackageReadinessRequest],
    PipelinePackageReadiness
  >(IPC_CHANNELS.chatProjectTemplatePackageReadiness, async (_event, req) => {
    if (!Array.isArray(req.packages) || req.packages.length > 26) {
      throw new Error(
        `Invalid ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} capability package review`,
      );
    }
    return reviewTemplatePackagesInDaemon(
      req.packages,
      observeTemplatePackageProbes,
    );
  });

  registerIpcHandler<[ChatProjectTemplateShareRevokeRequest], void>(
    IPC_CHANNELS.chatProjectTemplateShareRevoke,
    async (_event, req) => revokeChatProjectTemplateShare(req),
  );

  registerIpcHandler<[UpdateChatProjectRequest], void>(
    IPC_CHANNELS.chatProjectUpdate,
    async (event, req) => {
      const target = {
        dispatcher: runtime.dispatcher,
        caller: runtime.resolveCaller(event),
      };
      const metadata = projectedWorkspaceMetadataCommands(target);
      const guarded = projectedWorkspaceGuardedCommands(target);
      await serializeChatProjectOperation(() =>
        updateChatProject(req, {
          admitCoworkPresentation: (request) =>
            metadata.admitCoworkPresentation(request),
          updateCoworkSettings: (request) =>
            guarded.updateCoworkSettings(request),
          admitCoworkDefaultPlugins: (request) =>
            guarded.admitCoworkDefaultPlugins(request),
        }),
      );
    },
  );

  registerIpcHandler<[DeleteChatProjectRequest], void>(
    IPC_CHANNELS.chatProjectDelete,
    async (event, req) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      const lifecycle = projectedWorkspaceLifecycleCommands({
        dispatcher: runtime.dispatcher,
        caller: runtime.resolveCaller(event),
      });
      await deleteChatProject(req, lifecycle, assertCanRemove);
    },
  );

  registerIpcHandler<[ChatProjectClaudeMdRequest], ChatProjectClaudeMdResponse>(
    IPC_CHANNELS.chatProjectLoadClaudeMd,
    async (_event, req) =>
      serializeChatProjectOperation(() =>
        loadChatProjectClaudeMd(req.projectId),
      ),
  );

  registerIpcHandler<
    [SaveChatProjectClaudeMdRequest],
    SaveChatProjectClaudeMdResult
  >(IPC_CHANNELS.chatProjectSaveClaudeMd, async (_event, req) => {
    return serializeChatProjectOperation(() => saveChatProjectClaudeMd(req));
  });
}
