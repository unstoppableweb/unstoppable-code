import { changedDefaultPreset } from '@canopy/core-runtime/node/w5/workspace-metadata/cowork-settings';
import { z } from 'zod';
import { destructiveStep } from './w5-destructive-recovery';
import { afterW5Commit, currentW5CommitScope } from './w5-commit-scope';
import type { W5CommitOptions } from './w5-commit-scope';
import {
  commitW5BoundaryStep,
  w5CompositionLocks,
} from './w5-composition-operation';
import {
  checkW5ExpectedRevision,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import { runW5DecisionOnlyUnit } from './w5-pre-effect-retry';
import {
  createW5SingleDecisionOperation,
  type W5WireDecisionCall,
} from './w5-single-decision-operation';
import {
  desktopW5WriteRefusal,
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from './w5-commit-log-file-store';
import { reconcileManifestPluginDefaults } from './workspace-plugin-defaults';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { logMainProcessWarn } from './main-process-logging';
import {
  CoreCoworkTemplateInstallApplyParamsSchema,
  type CanopyJsonValue,
  type CoreCoworkTemplateInstallSeed,
} from '@canopy/protocol/canopy-core';
import { requireCoworkTemplateInstallDaemon } from './daemon-cowork-chat-project-route';
import {
  admitCoworkSettingsChange,
  applyCoworkTemplateInstall,
  CoworkWorkspaceRecordRefusedError,
  DEFAULT_COWORK_WORKSPACE_NAME,
  recordCoworkTemplateShare,
  recordCoworkWorkspaceMetadata,
  recordNewCoworkWorkspace,
  type CoworkSettingsPatch,
  type CoworkTemplateShareRecordSource,
  recordStagedCoworkWorkspace,
  publishCoworkWorkspaceRecord,
  discardCoworkWorkspaceRecord,
  provisionCoworkWorkspaceRecord,
} from './cowork-workspace-records';
import { resolveAutoArchiveDays } from '@canopy/desktop-shared/lib/archive-retention';
import { normalizePluginSelections } from '@canopy/desktop-shared/lib/plugin-selections-normalization';
import {
  hasLegacyAccountMcpRefs,
  pluginSelectionsEqual,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  ACCOUNT_MCP_REF_LOADER_WAIT,
  normalizeAccountMcpSelections,
} from '../mcp/account-catalog';
import { touchAllWorkspaceTargets } from './workspace-activity';
import { writeFile } from 'node:fs/promises';
import { getWorktreeItemStore } from './worktree-item-store';
import {
  recordSharedItemInstall,
  recordSharedItemUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import { basename, join, resolve } from 'node:path';
import { PROJECT_COLORS } from '@canopy/desktop-shared/constants/project-colors';
import {
  isDefaultCoworkWorkspaceId,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';
import {
  COWORK_HOME_WORKTREE_ID,
  DEFAULT_COWORK_WORKSPACE_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ChatProjectData,
  type CoworkSidebarItem,
  type SidebarItem,
  type WorkspaceOwnerBinding,
  type UpdateChatProjectRequest,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  ensureCoworkHomeScaffold,
  syncChatProjectAgentsMd,
} from './chat-project-utils';
import {
  activateWorkEntryWorkspace,
  clearWorkEntrySummariesForWorkspace,
  listWorkEntryIds,
} from './cowork-work-entries';
import {
  w5RecordReadPaths,
  getCoworkWorkspaceRootDir,
  getWorkspaceDir,
} from './paths';
import { isPathInside } from './path-safety';
import { projectPluginDefaultsWritten } from '../plugins/project-plugin-defaults-cache';
import {
  readAllSidebarItems,
  readAllSidebarItemsSnapshot,
  readWorkspaceIndexEntry,
  type SidebarItemsSnapshot,
} from './sidebar-items';
import {
  getWorkspaceManifestRepository,
  readWorkspaceConfigDetailed,
  runBeforeProjectPluginDefaultsChange,
} from './workspace-persistence';
import { markDesktopW5ReadCacheDirty } from '../canopy-runtime/w5-read-cache-server';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { sendToAllWindows } from './window-send';
import { IdentifierValidationError, validateId } from './validation';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import {
  CoreWorkspaceCreateParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
} from '@canopy/protocol/canopy-core';
import { cleanupPersistedWorktreeData } from './worktree-data-cleanup';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { serializeWorkspaceMutation } from './chat-project-operation-queue';
import { getWorkspaceContextService } from './workspace-context-service';
import { PROJECT_W5_STORAGE, withStorageAdmission } from './w5-storage';
import {
  detachedWorkCallback,
  settleAll,
} from '@canopy/desktop-shared/node/lib/detached-work';

const DEFAULT_COWORK_WORKSPACE_CREATED_AT = '2025-01-01T00:00:00.000Z';
export { DEFAULT_COWORK_WORKSPACE_NAME } from './cowork-workspace-records';

function isCoworkSidebarItem(item: SidebarItem): item is CoworkSidebarItem {
  return item.type === 'cowork';
}

function toChatProjectData(item: CoworkSidebarItem): ChatProjectData {
  const settings = item.cowork;
  return {
    id: item.id,
    privateMemory: item.privateMemory,
    privateMemoryManagedBy: item.privateMemoryManagedBy,
    name: item.name,
    createdAt: settings?.createdAt ?? DEFAULT_COWORK_WORKSPACE_CREATED_AT,
    color: item.color,
    ...(item.defaultPluginSelections !== undefined
      ? { defaultPluginSelections: item.defaultPluginSelections }
      : {}),
    ...(item.sharedTemplatePublicationKey !== undefined
      ? { sharedTemplatePublicationKey: item.sharedTemplatePublicationKey }
      : {}),
    ...(item.sharedTemplateExternalId !== undefined
      ? { sharedTemplateExternalId: item.sharedTemplateExternalId }
      : {}),
    ...(item.sharedTemplateContentHash !== undefined
      ? { sharedTemplateContentHash: item.sharedTemplateContentHash }
      : {}),
    ...(item.installedFromTemplateExternalId !== undefined
      ? {
          installedFromTemplateExternalId: item.installedFromTemplateExternalId,
        }
      : {}),
    ...(item.installedFromTemplateContentHash !== undefined
      ? {
          installedFromTemplateContentHash:
            item.installedFromTemplateContentHash,
        }
      : {}),
    ...(item.seededFromBlueprintExternalId !== undefined
      ? {
          seededFromBlueprintExternalId: item.seededFromBlueprintExternalId,
        }
      : {}),
    ...(settings?.description !== undefined
      ? { description: settings.description }
      : {}),
    ...(settings?.defaultModel !== undefined
      ? { defaultModel: settings.defaultModel }
      : {}),
    ...(settings?.starterPrompts !== undefined
      ? { starterPrompts: settings.starterPrompts }
      : {}),
    ...(settings?.startPage !== undefined
      ? { startPage: settings.startPage }
      : {}),
    ...(settings?.defaultPresetId !== undefined
      ? { defaultPresetId: settings.defaultPresetId }
      : {}),
    ...(settings?.presets !== undefined ? { presets: settings.presets } : {}),
    archiveRetentionDays: settings?.archiveRetentionDays ?? null,
    autoArchiveDays: settings?.autoArchiveDays ?? null,
    alwaysShow: item.alwaysShow !== false,
  };
}

function sortChatProjects(projects: ChatProjectData[]): ChatProjectData[] {
  return projects.slice().sort((left, right) => {
    const leftDefault = isDefaultCoworkWorkspaceId(left.id);
    const rightDefault = isDefaultCoworkWorkspaceId(right.id);
    if (leftDefault !== rightDefault) return leftDefault ? -1 : 1;
    return left.name.localeCompare(right.name, undefined, {
      sensitivity: 'base',
    });
  });
}

export interface OrgCoworkBlueprintSeed {
  externalId: string;
  document: SharedWorkspaceTemplateDocument;
  defaultPluginSelections: ChatTabPluginSelections;
}

export interface StageOrgCoworkWorkspaceInput {
  id: string;
  owner: WorkspaceOwnerBinding;
  externalPath?: string;
  blueprint?: OrgCoworkBlueprintSeed;
}

export function stageOrgCoworkWorkspace(
  input: StageOrgCoworkWorkspaceInput,
): Promise<void> {
  return serializeWorkspaceMutation(async () => {
    validateId(input.id, 'workspaceId');
    const blueprint = input.blueprint;
    const staged: CoworkSidebarItem = {
      id: input.id,
      name: blueprint?.document.name ?? input.id,
      type: 'cowork',
      color: blueprint?.document.color ?? PROJECT_COLORS[0],
      collapsed: false,
      order: 0,
      ...(input.externalPath ? { externalPath: input.externalPath } : {}),
      cowork: {
        createdAt: new Date().toISOString(),
        archiveRetentionDays: 7,
        ...(blueprint
          ? {
              description: blueprint.document.description,
              starterPrompts: blueprint.document.starterPrompts,
            }
          : {}),
      },
      ...(blueprint
        ? {
            defaultPluginSelections: blueprint.defaultPluginSelections,
            seededFromBlueprintExternalId: blueprint.externalId,
          }
        : {}),
      owner: input.owner,
    };
    const created = await recordStagedCoworkWorkspace({
      source: 'org_cowork_stage',
      item: staged,
    });
    if (created && !input.externalPath) {
      await ensureCoworkHomeScaffold(input.id);
      if (blueprint) {
        await writeFile(
          join(getCoworkWorkspaceRootDir(input.id), 'CLAUDE.md'),
          blueprint.document.instructions,
          'utf8',
        );
        await syncChatProjectAgentsMd(input.id);
      }
    }
  });
}

export function publishOrgCoworkWorkspace(input: {
  id: string;
  name: string;
  owner: WorkspaceOwnerBinding;
  precheck?: () => Promise<void>;
}): Promise<CoworkSidebarItem> {
  return serializeWorkspaceMutation(async () => {
    const item = await publishCoworkWorkspaceRecord({
      source: 'org_cowork_publish',
      workspaceId: input.id,
      name: input.name,
      owner: input.owner,
      precheck: input.precheck,
    });
    await activateWorkEntryWorkspace(input.id);
    sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, {
      workspaceId: input.id,
    });
    return item;
  });
}

export function discardStagedOrgCoworkWorkspace(
  id: string,
  projectId: string,
): Promise<void> {
  return serializeWorkspaceMutation(async () => {
    await discardCoworkWorkspaceRecord({
      source: 'org_cowork_discard',
      workspaceId: id,
      projectId,
    });
  });
}

async function ensureDefaultCoworkWorkspace(): Promise<CoworkSidebarItem> {
  const outcome = await provisionCoworkWorkspaceRecord({
    source: 'default_cowork_provision',
    workspaceId: DEFAULT_COWORK_WORKSPACE_ID,
  });
  if (outcome.notify)
    sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, {
      workspaceId: outcome.item.id,
    });
  return outcome.item;
}

const creationTokenSchema = CoreWorkspaceCreateParamsSchema.shape.creationToken;

export async function completeDaemonCoworkCreate(
  workspaceId: string,
  creationToken: string,
  signal?: AbortSignal,
): Promise<ChatProjectData | null> {
  if (signal?.aborted) throw new Error('App is closing');
  markDesktopW5ReadCacheDirty([
    { kind: 'manifest', workspaceId },
    { kind: 'worktrees', workspaceId },
  ]);
  const snapshot = await readAllSidebarItemsSnapshot({
    persistRemovalCleanup: false,
  });
  if (signal?.aborted) throw new Error('App is closing');
  if (snapshot.indexAuthority === 'absent') return null;
  if (snapshot.indexAuthority !== 'ok')
    throw new Error("The project list couldn't be read.");
  if (!snapshot.indexedWorkspaceIds.includes(workspaceId)) return null;
  const manifest = await getWorkspaceManifestRepository().read(workspaceId);
  if (signal?.aborted) throw new Error('App is closing');
  if (manifest.authority !== 'ok')
    throw new Error("The created project's settings couldn't be read.");
  const stored: unknown = manifest.document.creationToken;
  if (
    !creationTokenSchema.safeParse(stored).success ||
    typeof stored !== 'string' ||
    stored !== creationToken
  )
    return null;
  const created = (
    await listCoworkWorkspacesAsChatProjects(snapshot, {
      provisionDefaults: false,
    })
  ).find(({ id }) => id === workspaceId);
  if (signal?.aborted) throw new Error('App is closing');
  if (!created) throw new Error('Chat project not found');
  await ensureCoworkHomeScaffold(workspaceId, signal);
  if (signal?.aborted) throw new Error('App is closing');
  await activateWorkEntryWorkspace(workspaceId, {
    signal,
    propagateDurableError: true,
  });
  return created;
}

export async function listCoworkWorkspacesAsChatProjects(
  sidebarSnapshot?: SidebarItemsSnapshot,
  options: { provisionDefaults?: boolean } = {},
): Promise<ChatProjectData[]> {
  const {
    file: sidebarItems,
    indexAuthority,
    indexedWorkspaceIds,
  } = sidebarSnapshot ?? (await readAllSidebarItemsSnapshot());
  const provisionDefaults =
    options.provisionDefaults !== false &&
    desktopW5WriteRefusal() === undefined;
  const context = getWorkspaceContextService().getState().context;
  if (provisionDefaults && context.kind === 'organization') {
    detachedWorkCallback(() =>
      import('./org-cowork-binding-deps').then(
        ({ startOrgDefaultCoworkProvisioning }) =>
          startOrgDefaultCoworkProvisioning(context.organizationId),
        () => undefined,
      ),
    )();
  }
  const { items } = sidebarItems;
  const coworkItems = items.filter(isCoworkSidebarItem);

  const indexProvesDefaultMissing =
    indexAuthority === 'ok' || indexAuthority === 'absent';
  if (
    provisionDefaults &&
    indexProvesDefaultMissing &&
    !indexedWorkspaceIds.includes(DEFAULT_COWORK_WORKSPACE_ID) &&
    !coworkItems.some((item) => item.id === DEFAULT_COWORK_WORKSPACE_ID)
  ) {
    coworkItems.push(await ensureDefaultCoworkWorkspace());
  }

  return sortChatProjects(coworkItems.map(toChatProjectData));
}

export function createCoworkWorkspace(
  ...args: Parameters<typeof createAdmittedCoworkWorkspace>
): Promise<ChatProjectData> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    createAdmittedCoworkWorkspace(...args),
  );
}

async function createAdmittedCoworkWorkspace(
  name: string,
  createdAt: string = new Date().toISOString(),
  signal?: AbortSignal,
): Promise<ChatProjectData> {
  if (signal?.aborted) throw new Error('App is closing');
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('Project name is required');
  }

  const newItem = await recordNewCoworkWorkspace(
    {
      source: 'managed_create',
      name: trimmedName,
      createdAt,
    },
    signal,
  );
  const workspaceId = newItem.id;
  if (signal?.aborted) throw new Error('App is closing');
  await activateWorkEntryWorkspace(workspaceId, { signal });

  return toChatProjectData(newItem);
}

function templateInstallSeed(
  template: SharedWorkspaceTemplateDocument,
): CoreCoworkTemplateInstallSeed {
  return {
    description: template.description,
    ...(template.color === undefined ? {} : { color: template.color }),
    instructions: template.instructions,
    starterPrompts: template.starterPrompts,
    ...(template.startPage === undefined
      ? {}
      : { startPage: template.startPage }),
  };
}

function selectionsWire(
  selections: ChatTabPluginSelections,
): Record<string, CanopyJsonValue> {
  const json: unknown = JSON.parse(JSON.stringify(selections));
  return CoreCoworkTemplateInstallApplyParamsSchema.shape.defaultPluginSelections.parse(
    json,
  );
}

const unseededInstallProjects = new Map<string, string>();

interface InstallOrigin {
  readonly kind: 'template' | 'blueprint';
  readonly externalId: string;
}

function unseededInstallKey(origin: InstallOrigin): string {
  return `${origin.kind}:${origin.externalId}`;
}

async function createOrReuseUnseededProject(
  origin: InstallOrigin,
  name: string,
  create: CreateEmptyCoworkWorkspace,
): Promise<ChatProjectData> {
  const key = unseededInstallKey(origin);
  const pendingId = unseededInstallProjects.get(key);
  if (pendingId !== undefined) {
    const { items } = await readAllSidebarItems();
    const pending = items.find(
      (item): item is CoworkSidebarItem =>
        isCoworkSidebarItem(item) && item.id === pendingId,
    );
    const committedOrigin =
      pending?.installedFromTemplateExternalId !== undefined
        ? {
            kind: 'template',
            externalId: pending.installedFromTemplateExternalId,
          }
        : pending?.seededFromBlueprintExternalId !== undefined
          ? {
              kind: 'blueprint',
              externalId: pending.seededFromBlueprintExternalId,
            }
          : undefined;
    if (
      pending !== undefined &&
      (committedOrigin === undefined ||
        (committedOrigin.kind === origin.kind &&
          committedOrigin.externalId === origin.externalId))
    )
      return toChatProjectData(pending);
    unseededInstallProjects.delete(key);
  }
  await requireCoworkTemplateInstallDaemon();
  const project = await create(name);
  unseededInstallProjects.set(key, project.id);
  return project;
}

function seededProject(
  project: ChatProjectData,
  template: SharedWorkspaceTemplateDocument,
  defaultPluginSelections: ChatTabPluginSelections,
): ChatProjectData {
  return {
    ...project,
    description: template.description,
    ...(template.color === undefined ? {} : { color: template.color }),
    defaultPluginSelections,
    starterPrompts: template.starterPrompts,
    ...(template.startPage === undefined
      ? {}
      : { startPage: template.startPage }),
  };
}

export type CreateEmptyCoworkWorkspace = (
  name: string,
) => Promise<ChatProjectData>;

export async function createCoworkWorkspaceFromTemplate(
  template: SharedWorkspaceTemplateDocument,
  defaultPluginSelections: ChatTabPluginSelections,
  sourceTemplate: { externalId: string; contentHash: string },
  options: {
    create: CreateEmptyCoworkWorkspace;
    deferInstallCompletion?: boolean;
    name?: string;
  },
): Promise<ChatProjectData> {
  const existingInstall = await findCoworkWorkspaceTemplateInstall(
    sourceTemplate.externalId,
  );
  if (existingInstall?.installedFromTemplateContentHash !== undefined) {
    return existingInstall;
  }
  const origin: InstallOrigin = {
    kind: 'template',
    externalId: sourceTemplate.externalId,
  };
  const project =
    existingInstall ??
    (await createOrReuseUnseededProject(
      origin,
      options.name ?? template.name,
      options.create,
    ));
  const complete = options.deferInstallCompletion !== true;
  await applyCoworkTemplateInstall({
    workspaceId: project.id,
    defaultPluginSelections: selectionsWire(defaultPluginSelections),
    change: {
      kind: 'seed',
      origin: {
        kind: 'template',
        externalId: sourceTemplate.externalId,
        contentHash: sourceTemplate.contentHash,
        complete,
      },
      seed: templateInstallSeed(template),
    },
  });
  unseededInstallProjects.delete(unseededInstallKey(origin));
  if (complete) recordTemplateInstallSubscription(project.id, sourceTemplate);
  return {
    ...seededProject(project, template, defaultPluginSelections),
    installedFromTemplateExternalId: sourceTemplate.externalId,
    ...(complete
      ? { installedFromTemplateContentHash: sourceTemplate.contentHash }
      : {}),
  };
}

export async function createCoworkWorkspaceFromBlueprint(
  template: SharedWorkspaceTemplateDocument,
  defaultPluginSelections: ChatTabPluginSelections,
  sourceTemplate: { externalId: string; contentHash: string },
  options: { create: CreateEmptyCoworkWorkspace; name?: string },
): Promise<ChatProjectData> {
  const origin: InstallOrigin = {
    kind: 'blueprint',
    externalId: sourceTemplate.externalId,
  };
  const project = await createOrReuseUnseededProject(
    origin,
    options.name ?? template.name,
    options.create,
  );
  await applyCoworkTemplateInstall({
    workspaceId: project.id,
    defaultPluginSelections: selectionsWire(defaultPluginSelections),
    change: {
      kind: 'seed',
      origin: { kind: 'blueprint', externalId: sourceTemplate.externalId },
      seed: templateInstallSeed(template),
    },
  });
  unseededInstallProjects.delete(unseededInstallKey(origin));
  return {
    ...seededProject(project, template, defaultPluginSelections),
    seededFromBlueprintExternalId: sourceTemplate.externalId,
  };
}

export async function findCoworkWorkspaceTemplateInstall(
  externalId: string,
): Promise<ChatProjectData | null> {
  const sidebarItems = await readAllSidebarItems();
  const installed = sidebarItems.items.find(
    (item): item is CoworkSidebarItem =>
      isCoworkSidebarItem(item) &&
      item.installedFromTemplateExternalId === externalId,
  );
  return installed ? toChatProjectData(installed) : null;
}

export async function completeCoworkWorkspaceTemplateInstall(
  projectId: string,
  sourceTemplate: { externalId: string; contentHash: string },
  defaultPluginSelections: ChatTabPluginSelections,
): Promise<void> {
  await applyCoworkTemplateInstall({
    workspaceId: projectId,
    defaultPluginSelections: selectionsWire(defaultPluginSelections),
    change: {
      kind: 'complete',
      externalId: sourceTemplate.externalId,
      contentHash: sourceTemplate.contentHash,
    },
  });
  recordTemplateInstallSubscription(projectId, sourceTemplate);
}

function recordTemplateInstallSubscription(
  projectId: string,
  sourceTemplate: { externalId: string; contentHash: string },
): void {
  recordSharedItemInstall({
    kind: 'workspace-template',
    remoteId: sourceTemplate.externalId,
    sourceKind: 'shared',
    contentHash: sourceTemplate.contentHash,
    localId: projectId,
  });
}

export async function listCoworkTemplateInstallsForBackfill(): Promise<
  Array<{ workspaceId: string; externalId: string; contentHash: string | null }>
> {
  const { items } = await readAllSidebarItems();
  const installs: Array<{
    workspaceId: string;
    externalId: string;
    contentHash: string | null;
  }> = [];
  for (const item of items) {
    if (
      !isCoworkSidebarItem(item) ||
      item.installedFromTemplateExternalId === undefined
    )
      continue;
    installs.push({
      workspaceId: item.id,
      externalId: item.installedFromTemplateExternalId,
      contentHash: item.installedFromTemplateContentHash ?? null,
    });
  }
  return installs;
}

export async function createExternalCoworkWorkspace(
  folderPath: string,
  name?: string,
): Promise<CoworkSidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    serializeWorkspaceMutation(() =>
      createExternalCoworkWorkspaceSerialized(folderPath, name),
    ),
  );
}

async function createExternalCoworkWorkspaceSerialized(
  folderPath: string,
  name?: string,
): Promise<CoworkSidebarItem> {
  const newItem = await recordNewCoworkWorkspace({
    source: 'external_import',
    name: name?.trim() || basename(folderPath),
    createdAt: new Date().toISOString(),
    externalPath: folderPath,
  });
  const workspaceId = newItem.id;
  await afterW5Commit(() => activateWorkEntryWorkspace(workspaceId));

  return newItem;
}

export async function updateCoworkWorkspace(
  req: UpdateChatProjectRequest,
  commit?: W5CommitOptions,
): Promise<void> {
  await serializeWorkspaceMutation(() =>
    withArchivedWorkspaceOperationLock(req.projectId, async () => {
      await commitW5BoundaryStep(
        commit,
        commit
          ? w5CompositionLocks({ index: true, manifests: [req.projectId] })
          : [],
        () =>
          recordCoworkWorkspaceMetadata({
            source: 'chat_project_update',
            workspaceId: req.projectId,
            change: { kind: 'settings', request: req },
          }),
      );
    }),
  );
}

export interface CoworkSettingsUpdateRequest
  extends UpdateChatProjectRequest, W5BoundaryOptions {}

export interface CoworkSettingsUpdateOutcome {
  workspaceId: string;
}

const coworkSettingsUpdateOutcomeSchema = z.object({ workspaceId: z.string() });

const isCoworkRecordRefusal = (error: unknown): boolean =>
  error instanceof CoworkWorkspaceRecordRefusedError;

const runCoworkSettingsCommand =
  createW5SingleDecisionOperation<'chat_project_update'>(isCoworkRecordRefusal);

function coworkSettingsRunner(
  wire: W5WireDecisionCall<never> | undefined,
): typeof runCoworkSettingsCommand {
  return wire
    ? createW5SingleDecisionOperation<'chat_project_update'>(
        isCoworkRecordRefusal,
        wire,
      )
    : runCoworkSettingsCommand;
}

function isRefusedCoworkSettingsDecision(error: unknown): boolean {
  return (
    error instanceof CoworkWorkspaceRecordRefusedError ||
    error instanceof W5RevisionConflictError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof IdentifierValidationError
  );
}

export function withCoworkSettingsHold<T>(
  workspaceId: string,
  work: () => Promise<T>,
): Promise<T> {
  return serializeWorkspaceMutation(() =>
    withArchivedWorkspaceOperationLock(workspaceId, work),
  );
}

export function refuseUnwritableCoworkScope(projectId: string): void {
  if (!isWritableScope(projectId))
    throw new CoworkWorkspaceRecordRefusedError(
      'invalid-request',
      READ_ONLY_SCOPE_ERROR,
    );
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(projectId))
    throw new CoworkWorkspaceRecordRefusedError(
      'invalid-request',
      `Project ${projectId} can't be changed this way.`,
    );
}

export function admitCoworkSettingsDaemonSave(
  request: CoworkSettingsUpdateRequest,
): CoworkSettingsPatch {
  if (currentW5CommitScope())
    throw new CoworkWorkspaceRecordRefusedError(
      'invalid-request',
      'Standalone Cowork settings changes cannot join a parent commit',
    );
  return admitCoworkSettingsChange(request);
}

export async function prepareCoworkSettingsDaemonSave(
  workspaceId: string,
  settings: CoworkSettingsPatch,
  daemon: {
    readonly stampsWorkEntryBaseline: boolean;
    readonly resolvesAccountMcpRefsFor?: string | null;
  },
  startedAs: string | null,
): Promise<CoworkSettingsPatch> {
  const daemonResolvesRefs =
    (daemon.resolvesAccountMcpRefsFor ?? null) !== null;
  const forSaveAccount = {
    ...ACCOUNT_MCP_REF_LOADER_WAIT,
    accountId: startedAs,
  };
  const presets = settings.presets
    ? await Promise.all(
        settings.presets.map(async (preset) => {
          const pluginSelections = normalizePluginSelections(
            preset.pluginSelections,
          );
          return {
            ...preset,
            pluginSelections: daemonResolvesRefs
              ? pluginSelections
              : await normalizeAccountMcpSelections(
                  pluginSelections,
                  undefined,
                  forSaveAccount,
                ),
          };
        }),
      )
    : undefined;
  const prepared: CoworkSettingsPatch = {
    ...settings,
    ...(presets !== undefined ? { presets } : {}),
  };
  const mayChangeDefaults =
    prepared.presets !== undefined || prepared.defaultPresetId !== undefined;
  const mayTurnOnAutoDelete =
    !daemon.stampsWorkEntryBaseline &&
    (prepared.archiveRetentionDays !== undefined ||
      prepared.autoArchiveDays !== undefined);
  if (!mayChangeDefaults && !mayTurnOnAutoDelete) return prepared;
  const { config, authority } = await readWorkspaceConfigDetailed(workspaceId);
  if (authority !== 'ok' || config.type !== 'cowork') return prepared;

  const prevCowork = config.cowork ?? {};
  const nextCowork = {
    ...prevCowork,
    ...(prepared.description !== undefined && {
      description: prepared.description,
    }),
    ...(prepared.defaultModel !== undefined && {
      defaultModel: prepared.defaultModel,
    }),
    ...(prepared.defaultPresetId !== undefined && {
      defaultPresetId: prepared.defaultPresetId,
    }),
    ...(prepared.presets !== undefined && { presets: prepared.presets }),
    ...(prepared.archiveRetentionDays !== undefined && {
      archiveRetentionDays: prepared.archiveRetentionDays,
    }),
    ...(prepared.autoArchiveDays !== undefined && {
      autoArchiveDays: prepared.autoArchiveDays,
    }),
    ...(prepared.starterPrompts !== undefined && {
      starterPrompts: prepared.starterPrompts,
    }),
    ...(prepared.startPage !== undefined &&
      prepared.startPage !== null && { startPage: prepared.startPage }),
  };
  if (prepared.startPage === null) delete nextCowork.startPage;

  if (
    mayTurnOnAutoDelete &&
    resolveAutoArchiveDays(
      'cowork',
      prevCowork.archiveRetentionDays,
      prevCowork.autoArchiveDays,
    ) === null &&
    resolveAutoArchiveDays(
      'cowork',
      nextCowork.archiveRetentionDays,
      nextCowork.autoArchiveDays,
    ) !== null
  ) {
    try {
      await touchAllWorkspaceTargets(workspaceId);
    } catch (error) {
      throw new CoworkWorkspaceRecordRefusedError(
        'activity-unavailable',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (
    daemonResolvesRefs &&
    hasLegacyAccountMcpRefs(
      nextCowork.presets?.find(({ id }) => id === nextCowork.defaultPresetId)
        ?.pluginSelections,
    )
  ) {
    await runBeforeProjectPluginDefaultsChange(
      workspaceId,
      config.defaultPluginSelections,
      config.disabledGlobalPluginSelections,
    );
    return prepared;
  }
  const selectedPreset = changedDefaultPreset(
    prevCowork,
    nextCowork,
    normalizePluginSelections,
  );
  if (selectedPreset !== undefined) {
    const nextDefaults = await normalizeAccountMcpSelections(
      normalizePluginSelections(selectedPreset.pluginSelections),
      undefined,
      forSaveAccount,
    );
    const defaultsChanged = !pluginSelectionsEqual(
      normalizePluginSelections(config.defaultPluginSelections),
      normalizePluginSelections(nextDefaults),
    );
    if (defaultsChanged) {
      await runBeforeProjectPluginDefaultsChange(
        workspaceId,
        config.defaultPluginSelections,
        config.disabledGlobalPluginSelections,
      );
    }
  }

  return prepared;
}

async function reconcileCoworkSettings(
  workspaceId: string,
  replayed: boolean,
): Promise<void> {
  await reconcileManifestPluginDefaults(workspaceId, replayed);
  try {
    await readAllSidebarItems({ persistRemovalCleanup: false });
  } catch (error) {
    logMainProcessWarn('[cowork-settings] sidebar refresh failed', {
      workspaceId,
      error,
    });
  }
  scheduleDesktopStructureChanged('structural.cowork-workspace');
}

export async function updateCoworkWorkspaceSettings(
  request: CoworkSettingsUpdateRequest,
  wire?: W5WireDecisionCall<CoworkSettingsUpdateOutcome>,
): Promise<CoworkSettingsUpdateOutcome> {
  const { projectId: workspaceId, expectedRevision, idempotencyKey } = request;
  if (currentW5CommitScope())
    throw new CoworkWorkspaceRecordRefusedError(
      'invalid-request',
      'Standalone Cowork settings changes cannot join a parent commit',
    );
  const settings = admitCoworkSettingsChange(request);
  const resource = { kind: 'workspace', workspaceId } as const;
  const outcome: CoworkSettingsUpdateOutcome = { workspaceId };
  let executed = false;
  let result: CoworkSettingsUpdateOutcome;
  try {
    result = await runW5DecisionOnlyUnit('core.workspace.cowork.update', () => {
      executed = false;
      return coworkSettingsRunner(wire)(
        {
          operation: 'core.workspace.cowork.update',
          source: 'chat_project_update',
          idempotencyKey,
          parameters: () => ({ workspaceId, settings }),
          storage: PROJECT_W5_STORAGE,
        },
        () => Promise.resolve(),
        (saved) => coworkSettingsUpdateOutcomeSchema.parse(saved),
        (_admitted, options) => {
          executed = true;
          return serializeWorkspaceMutation(() =>
            withArchivedWorkspaceOperationLock(workspaceId, async () => {
              await checkW5ExpectedRevision(resource, expectedRevision);
              await updateCoworkWorkspace(
                { projectId: workspaceId, ...settings },
                {
                  ...options,
                  expectedRevisions: w5ExpectedRevision(
                    resource,
                    expectedRevision,
                  ),
                  ...(options.receipt ? { outcome } : {}),
                },
              );
              return outcome;
            }),
          );
        },
      );
    });
  } catch (error) {
    if (executed && !isRefusedCoworkSettingsDecision(error))
      await reconcileCoworkSettings(workspaceId, false);
    throw error;
  }
  if (!executed) await reconcileCoworkSettings(workspaceId, true);
  return result;
}

export async function setCoworkWorkspaceTemplateShareMetadata(
  projectId: string,
  metadata: { externalId: string; pinnedContentHash: string },
): Promise<void> {
  await recordCoworkTemplateShare({
    source: 'template_share_publish',
    workspaceId: projectId,
    change: { kind: 'share', metadata },
  });
}

export async function clearCoworkWorkspaceTemplateShare(
  projectId: string,
  source: CoworkTemplateShareRecordSource,
): Promise<void> {
  await recordCoworkTemplateShare({
    source,
    workspaceId: projectId,
    change: { kind: 'share', metadata: null },
  });
}

export async function setCoworkWorkspaceTemplatePublicationKey(
  projectId: string,
  publicationKey: string,
): Promise<void> {
  await recordCoworkTemplateShare({
    source: 'template_share_publish',
    workspaceId: projectId,
    change: { kind: 'publication', publicationKey },
  });
}

function assertWorkspaceMetadataDirDisjointFromExternalFolder(
  workspaceMetadataDir: string,
  externalPath: string,
): void {
  const resolvedMetadataDir = resolve(workspaceMetadataDir);
  const resolvedFolderPath = resolve(externalPath);

  const metadataDirIsInsideFolder = isPathInside(
    resolvedFolderPath,
    resolvedMetadataDir,
  );
  const folderIsInsideMetadataDir = isPathInside(
    resolvedMetadataDir,
    resolvedFolderPath,
  );

  if (metadataDirIsInsideFolder || folderIsInsideMetadataDir) {
    throw new Error(
      'Refusing to delete cowork project: its metadata directory and external folder overlap.',
    );
  }
}

export async function deleteCoworkWorkspace(
  workspaceId: string,
  options: {
    commitIndexRemoval: () => Promise<void>;
    indexRemovalRolledBack: () => boolean;
  },
): Promise<void> {
  validateId(workspaceId, 'projectId');

  if (isDefaultCoworkWorkspaceId(workspaceId)) {
    throw new Error(
      `The ${DEFAULT_COWORK_WORKSPACE_NAME} project cannot be deleted`,
    );
  }

  const [indexEntry, { items }, config] = await settleAll([
    readWorkspaceIndexEntry(workspaceId),
    readAllSidebarItems(),
    readWorkspaceConfigDetailed(workspaceId),
  ]);
  const existing = items.find(
    (item): item is CoworkSidebarItem =>
      isCoworkSidebarItem(item) && item.id === workspaceId,
  );
  if (!existing && indexEntry?.type !== 'cowork') {
    throw new Error('Chat project not found');
  }
  if (config.authority === 'unreadable') {
    throw new Error(
      'Refusing to delete cowork project: its configuration could not be read, so its external folder is unknown.',
    );
  }

  const workspaceMetadataDir = getWorkspaceDir(workspaceId);
  if (config.config.externalPath !== undefined) {
    assertWorkspaceMetadataDirDisjointFromExternalFolder(
      workspaceMetadataDir,
      config.config.externalPath,
    );
  }

  const {
    prepareWorkspaceBrowserRetirement,
    commitTaskBrowserRetirement,
    abortTaskBrowserRetirement,
  } = await import('../browser/browser-profile-lifecycle');
  const browserRetirements =
    await prepareWorkspaceBrowserRetirement(workspaceId);
  let ownerCommitted = false;
  let commitAttempted = false;
  try {
    const entryIds = await listWorkEntryIds(workspaceId);
    if (workspaceId === STANDALONE_CHAT_PROJECT_ID) entryIds.length = 0;
    else entryIds.push(COWORK_HOME_WORKTREE_ID);
    for (const worktreeId of entryIds) {
      await cleanupPersistedWorktreeData(workspaceId, worktreeId, {
        deferLocalWatcherCancellationCommit: true,
        deferTerminalRecordRetirement: true,
        failWhileChatsStay: true,
      });
    }
    await destructiveStep('cowork-summaries-removal', () =>
      clearWorkEntrySummariesForWorkspace(workspaceId),
    );
    await destructiveStep('workspace-non-w5-children-removal', () =>
      getWorktreeItemStore().purge({
        scope: 'workspace',
        workspaceId,
        stage: 'items',
      }),
    );
    commitAttempted = true;
    await options.commitIndexRemoval();
    ownerCommitted = true;
    if (existing?.installedFromTemplateExternalId !== undefined)
      recordSharedItemUninstall({
        kind: 'workspace-template',
        remoteId: existing.installedFromTemplateExternalId,
        sourceKind: 'shared',
        localId: workspaceId,
      });
    for (const entry of browserRetirements)
      await destructiveStep('browser-retirement', () =>
        commitTaskBrowserRetirement(workspaceId, entry.worktreeId),
      );
    await destructiveStep('workspace-directory-removal', () =>
      getWorktreeItemStore().purge({
        scope: 'workspace',
        workspaceId,
        stage: 'folder',
        worktreeIds: [],
      }),
    );
  } catch (error) {
    if (!ownerCommitted) {
      try {
        for (const entry of browserRetirements)
          await abortTaskBrowserRetirement(entry.operationId);
      } finally {
        if (!commitAttempted || options.indexRemovalRolledBack())
          await activateWorkEntryWorkspace(workspaceId);
      }
    }
    throw error;
  } finally {
    if (ownerCommitted)
      projectPluginDefaultsWritten({
        configPath: w5RecordReadPaths.manifest(workspaceId),
        workspaceId,
        layerChanged: true,
      });
  }
}
