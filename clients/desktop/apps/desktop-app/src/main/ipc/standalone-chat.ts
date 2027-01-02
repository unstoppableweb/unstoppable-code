import { historyRecords } from '../canopy-runtime/daemon-chat-history-reads';
import { readChatArchiveMetadata } from '../lib/chat-archives';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { type IpcMainInvokeEvent } from 'electron';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readChatArchivesFile } from '../lib/chat-archives';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
  DEFAULT_CHAT_PROJECT_ID,
  DEFAULT_CHAT_PROJECT_NAME,
  IPC_CHANNELS,
  type ChatProjectData,
  type ChatTabPluginSelections,
  type CoworkWorkspaceSettings,
  type PersistedChatTab,
  type StandaloneArchiveReadRequest,
  type StandaloneArchiveReadResponse,
  type StandaloneArchiveResumeRequest,
  type StandaloneArchiveResumeResponse,
  type StandaloneChatListResponse,
  type StandaloneChatMeta,
  type StandaloneProjectExportRequest,
  type StandaloneProjectExportResponse,
  type StandaloneProjectFile,
  type StandaloneProjectImportRequest,
  type StandaloneProjectImportResponse,
  type StandaloneWorkspaceSnapshotRequest,
  type StandaloneWorkspaceSnapshotResponse,
  type AgentModelConfig,
  type CoworkWorkEntryData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { getWorkspaceType } from '../lib/workspace-registry';
import { enqueueWorkspaceLocalMemoryImportBatch } from '../memory/local/import/import-job';

function legacyArchiveWorktreeId(projectId: string): string {
  return projectId === APP_ADVISOR_PROJECT_ID
    ? APP_ADVISOR_WORKTREE_ID
    : COWORK_HOME_WORKTREE_ID;
}
import {
  generateChatSummary,
  type SummaryResult,
} from '@canopy/core-runtime/node/agent/session';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { ensureCoworkHomeScaffold } from '../lib/chat-project-utils';
import { getChatStateCommandPort } from './chat-state';
import { isPathInside } from '../lib/path-safety';
import {
  getWorkspaceDir,
  getWorkspaceHomeDir,
  getCoworkWorkspaceRootDir,
} from '../lib/paths';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  appendWorkEntryRowsReportingInserted,
  listWorkEntryIds,
  parseWorkEntriesFile,
  removeInsertedWorkEntryRow,
} from '../lib/cowork-work-entries';
import { homeChatWorkEntryId } from '../lib/cowork-work-entry-migration';
import {
  exportWorkEntryRegistry,
  importWorkEntryRegistry,
  workEntryRegistryBundleSource,
} from '../lib/work-entry-repository';
import {
  getCoworkArtifactsIndexFilePath,
  getCoworkManagedSubdir,
} from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  bundleMcpChoices,
  readMcpServersBefore,
  saveReturningChatsWithChoices,
  saveReturningChatsWithDualChoices,
} from '../lib/inherited-plugin-defaults-normalization';
import {
  initStandaloneChatOnDaemon,
  resumeStandaloneArchiveOnDaemon,
  resumedTabForDisplay,
} from '../canopy-runtime/daemon-chat-standalone-route';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  discardChatBundleOnDaemon,
  exportChatBundleOnDaemon,
  installChatBundleOnDaemon,
  prepareChatBundleOnDaemon,
} from '../canopy-runtime/daemon-chat-bundle-route';
import { UNREADABLE_ARCHIVED_CHATS_ID } from '@canopy/protocol/canopy-core/core/chat/history-archive';
import {
  createCoworkWorkspace,
  listCoworkWorkspacesAsChatProjects,
} from '../lib/cowork-workspace-crud';
import { readWorkspaceIndexEntry } from '../lib/sidebar-items';
import { recordCoworkWorkspaceMetadata } from '../lib/cowork-workspace-records';
import { serializeChatProjectOperation } from '../lib/chat-project-operation-queue';
import {
  normalizeCoworkSettings,
  readWorkspaceConfig,
} from '../lib/workspace-persistence';
import {
  loadHistoryIndex,
  rebuildHistoryIndex,
} from '../lib/standalone-history-index';
import {
  buildDefaultStandaloneProjectFile,
  readStandaloneProjectFile,
} from '../lib/standalone-project-state';
import {
  listBotHistoryOnDaemon,
  readStandaloneHistoryArchiveOnDaemon,
  routesBotChatRead,
  routesCoworkHistoryRead,
  standaloneArchiveForDisplay,
} from '../canopy-runtime/daemon-chat-archive-route';
import { standaloneArchiveForWindow } from '../canopy-runtime/daemon-chat-stored-attachments';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { readStandaloneProjectMetadataFields } from '../lib/standalone-project-metadata';
import { validateId } from '../lib/validation';
import { chooseDirectoryForEvent } from '../lib/dialog-window';
import { registerIpcHandler } from './register';
import { isRecord } from '../lib/type-guards';
import { slugify } from '@canopy/core-runtime/node/identifiers';
import { recordStandaloneFeatureTelemetry } from '../lib/desktop-telemetry';
import {
  settleAll,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';

function parseImportedStandaloneProjectFile(
  raw: string,
): StandaloneProjectFile | null {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.id !== 'string' ||
    typeof parsed.name !== 'string' ||
    typeof parsed.createdAt !== 'string'
  ) {
    return null;
  }

  const settings = isRecord(parsed.settings) ? parsed.settings : undefined;
  return {
    version: 1,
    id: parsed.id,
    name: parsed.name,
    createdAt: parsed.createdAt,
    ...readStandaloneProjectMetadataFields(parsed),
    ...(Array.isArray(parsed.presets) ? { presets: parsed.presets } : {}),
    ...(settings
      ? {
          settings: {
            ...(settings.archiveRetentionDays === null ||
            (typeof settings.archiveRetentionDays === 'number' &&
              Number.isInteger(settings.archiveRetentionDays) &&
              settings.archiveRetentionDays >= 0 &&
              settings.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS)
              ? { archiveRetentionDays: settings.archiveRetentionDays }
              : {}),
          },
        }
      : {}),
  };
}

function resolveChatProjectId(projectId?: string): string {
  return projectId ?? DEFAULT_CHAT_PROJECT_ID;
}

function defaultProjectData(projectId: string): ChatProjectData {
  return {
    id: projectId,
    name:
      projectId === DEFAULT_CHAT_PROJECT_ID
        ? DEFAULT_CHAT_PROJECT_NAME
        : 'Untitled Project',
    createdAt:
      projectId === DEFAULT_CHAT_PROJECT_ID
        ? '2025-01-01T00:00:00.000Z'
        : new Date().toISOString(),
    archiveRetentionDays: 7,
  };
}

export async function initStandaloneChat(projectId?: string): Promise<void> {
  const resolvedProjectId = resolveChatProjectId(projectId);
  validateId(resolvedProjectId, 'projectId');
  if (getElectronDaemonHealth().isLatched()) return;
  let coworkWorkspaceId = resolveCoworkWorkspaceId(resolvedProjectId);
  try {
    coworkWorkspaceId = (
      await initStandaloneChatOnDaemon({ projectId: resolvedProjectId })
    ).workspaceId;
    await ensureCoworkHomeScaffold(coworkWorkspaceId);
  } catch (error) {
    await rebuildHistoryIndex(coworkWorkspaceId).catch(() => undefined);
    throw error;
  }
  await rebuildHistoryIndex(coworkWorkspaceId);
  const isCoworkWorkspace = getWorkspaceType(coworkWorkspaceId) === 'cowork';
  if (isCoworkWorkspace) {
    trackDetachedWork(() =>
      enqueueWorkspaceLocalMemoryImportBatch(coworkWorkspaceId).catch(
        () => undefined,
      ),
    );
  }
}

export async function listChats(
  projectId?: string,
  options: { readOnly?: boolean } = {},
): Promise<StandaloneChatListResponse> {
  const resolvedProjectId = resolveChatProjectId(projectId);
  const chats: StandaloneChatMeta[] = [];
  for await (const { metadata: meta } of historyRecords(
    resolvedProjectId,
    'metadata',
  )) {
    if (!meta) continue;
    chats.push({
      id: meta.id,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.customTitle !== undefined
        ? { customTitle: meta.customTitle }
        : {}),
      description: meta.description,
      createdAt: meta.createdAt,
      ...(meta.messageCount !== undefined
        ? { messageCount: meta.messageCount }
        : {}),
      ...(meta.lastMessageAt ? { lastMessageAt: meta.lastMessageAt } : {}),
      ...(meta.pluginSelections
        ? { pluginSelections: meta.pluginSelections }
        : {}),
      ...(meta.providerType ? { providerType: meta.providerType } : {}),
      ...(meta.archived ? { archived: meta.archived } : {}),
      ...(meta.archivedAt ? { archivedAt: meta.archivedAt } : {}),
      ...(meta.sharedRun ? { sharedRun: meta.sharedRun } : {}),
    });
  }

  const unifiedArchives = await (
    options.readOnly || !isChatStateConstructionAdmitted()
      ? readChatArchiveMetadata
      : readChatArchivesFile
  )(
    resolveCoworkWorkspaceId(resolvedProjectId),
    legacyArchiveWorktreeId(resolvedProjectId),
  );
  const existingIds = new Set(chats.map((chat) => chat.id));
  for (const entry of unifiedArchives.archived) {
    if (existingIds.has(entry.tab.id)) continue;
    const lastMessageAt = entry.tab.transcript
      ? entry.tab.transcript.lastMessageAt
      : entry.tab.messages[entry.tab.messages.length - 1]?.timestamp;
    chats.push({
      id: entry.tab.id,
      title: entry.tab.title,
      ...(entry.tab.customTitle !== undefined
        ? { customTitle: entry.tab.customTitle }
        : {}),
      description: entry.tab.description ?? entry.tab.title,
      createdAt: entry.tab.createdAt,
      messageCount:
        entry.tab.transcript?.messageCount ??
        entry.tab.transcript?.committedMessageCount ??
        entry.tab.messages.length,
      ...(lastMessageAt !== undefined
        ? { lastMessageAt: new Date(lastMessageAt).toISOString() }
        : {}),
      ...(entry.tab.pluginSelections
        ? { pluginSelections: entry.tab.pluginSelections }
        : {}),
      ...(entry.tab.providerType
        ? { providerType: entry.tab.providerType }
        : {}),
      archived: true,
      archivedAt: entry.archivedAt,
      ...(entry.tab.sharedRun ? { sharedRun: entry.tab.sharedRun } : {}),
    });
  }

  chats.sort((a, b) => {
    const left = a.archivedAt ?? a.lastMessageAt ?? a.createdAt;
    const right = b.archivedAt ?? b.lastMessageAt ?? b.createdAt;
    return new Date(right).getTime() - new Date(left).getTime();
  });
  return { chats };
}

export async function generateChatSummaryForProject(
  userMessage: string,
  options?: {
    projectId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
    modelConfig?: AgentModelConfig;
    cwd?: string;
    workOwner?: WorkOwner | null;
    observabilityTaskKey?: string;
  },
): Promise<SummaryResult> {
  const resolvedProjectId = resolveChatProjectId(options?.projectId);
  const cwd =
    options?.cwd ??
    getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(resolvedProjectId));
  return generateChatSummary(userMessage, {
    purpose: 'chat-title',
    model: options?.model,
    thinkingLevel: options?.thinkingLevel,
    modelConfig: options?.modelConfig,
    cwd,
    workspaceId: resolvedProjectId,
    ...(options && Object.prototype.hasOwnProperty.call(options, 'workOwner')
      ? { workOwner: options.workOwner }
      : {}),
    observabilityTaskKey: options?.observabilityTaskKey,
  });
}

function firstDefined<T>(
  primary: T | undefined,
  fallback: T | undefined,
): T | undefined {
  return primary !== undefined ? primary : fallback;
}

async function getWorkspaceProjectFile(
  projectId: string,
): Promise<StandaloneProjectFile> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  await ensureCoworkHomeScaffold(workspaceId);

  const [indexEntry, workspaceConfig, legacy] = await settleAll([
    readWorkspaceIndexEntry(workspaceId),
    readWorkspaceConfig(workspaceId),
    readStandaloneProjectFile(projectId),
  ]);
  const cowork = workspaceConfig.cowork;
  const fallback =
    legacy ?? buildDefaultStandaloneProjectFile(defaultProjectData(projectId));

  const name = indexEntry?.name ?? fallback.name;
  const color = firstDefined(indexEntry?.color, fallback.color);
  const createdAt =
    firstDefined(cowork?.createdAt, fallback.createdAt) ?? fallback.createdAt;
  const description = firstDefined(cowork?.description, fallback.description);
  const defaultModel = firstDefined(
    cowork?.defaultModel,
    fallback.defaultModel,
  );
  const defaultPresetId = firstDefined(
    cowork?.defaultPresetId,
    fallback.defaultPresetId,
  );
  const presets = firstDefined(cowork?.presets, fallback.presets);
  const archiveRetentionDays = firstDefined(
    cowork?.archiveRetentionDays,
    fallback.settings?.archiveRetentionDays,
  );

  return {
    version: 1,
    id: workspaceId,
    name,
    createdAt,
    ...(color !== undefined ? { color } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultPresetId !== undefined ? { defaultPresetId } : {}),
    ...(presets !== undefined ? { presets } : {}),
    ...(archiveRetentionDays !== undefined
      ? { settings: { archiveRetentionDays } }
      : {}),
  };
}

const UNREADABLE_ARCHIVED_CHATS_REASON =
  'Some of this project’s archived chats couldn’t be read, so they can’t be opened or resumed. Their files weren’t changed or deleted.';

export async function readArchive(
  req: StandaloneArchiveReadRequest,
): Promise<StandaloneArchiveReadResponse> {
  if (req.chatId === UNREADABLE_ARCHIVED_CHATS_ID)
    return {
      snapshot: null,
      summary: UNREADABLE_ARCHIVED_CHATS_REASON,
      legacySummaryOnly: true,
    };
  return standaloneArchiveForDisplay(
    await readStandaloneHistoryArchiveOnDaemon({
      projectId: req.projectId,
      chatId: req.chatId,
    }),
  );
}

async function readInstalledResumedTab(
  workspaceId: string,
  entryId: string,
  chatId: string,
): Promise<PersistedChatTab | undefined> {
  const port = getChatStateCommandPort();
  if (!port) return undefined;
  try {
    const { tabsFile } = await port.getState({
      projectId: workspaceId,
      worktreeId: entryId,
    });
    return tabsFile.tabs.find((tab) => tab.id === chatId);
  } catch {
    return undefined;
  }
}

async function resumeArchive(
  req: StandaloneArchiveResumeRequest,
): Promise<StandaloneArchiveResumeResponse> {
  if (req.chatId === UNREADABLE_ARCHIVED_CHATS_ID)
    throw new Error(UNREADABLE_ARCHIVED_CHATS_REASON);
  if (req.destinationEntryId !== undefined) {
    validateId(req.destinationEntryId, 'destinationEntryId');
  }
  const workspaceId = resolveCoworkWorkspaceId(req.projectId);
  const before = await readMcpServersBefore(workspaceId);
  const idempotencyKey = randomUUID();
  const result = await saveReturningChatsWithDualChoices(
    workspaceId,
    before,
    ({ unified, legacy }) =>
      resumeStandaloneArchiveOnDaemon(
        {
          projectId: req.projectId,
          chatId: req.chatId,
          mode: req.mode,
          ...(req.destinationEntryId !== undefined
            ? { destinationEntryId: req.destinationEntryId }
            : {}),
          ...(unified ? { mcpChoices: bundleMcpChoices(unified) } : {}),
          ...(legacy ? { legacyMcpChoices: bundleMcpChoices(legacy) } : {}),
        },
        idempotencyKey,
      ),
  );
  if (result.installed && req.destinationEntryId !== undefined) {
    const installed = await readInstalledResumedTab(
      workspaceId,
      req.destinationEntryId,
      result.tab.id,
    );
    if (installed) return { tab: installed };
  }
  return { tab: resumedTabForDisplay(result.tab, result.installed) };
}

export async function loadWorkspace(
  req: StandaloneWorkspaceSnapshotRequest,
): Promise<StandaloneWorkspaceSnapshotResponse> {
  const [project, archives] = await settleAll([
    getWorkspaceProjectFile(req.projectId),
    loadHistoryIndex(req.projectId),
  ]);
  return {
    project,
    archives,
  };
}

interface CoworkWorkspaceExportManifest {
  version: 1 | 2;
  name: string;
  color?: string;
  cowork?: CoworkWorkspaceSettings;
  defaultPluginSelections?: ChatTabPluginSelections;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function parseCoworkWorkspaceExportManifest(
  raw: string,
): CoworkWorkspaceExportManifest | null {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    typeof parsed.name !== 'string'
  ) {
    return null;
  }
  const cowork = normalizeCoworkSettings(parsed.cowork);
  const defaultPluginSelections =
    parsed.defaultPluginSelections === undefined
      ? undefined
      : normalizePluginSelections(parsed.defaultPluginSelections);
  return {
    version: parsed.version,
    name: parsed.name,
    ...(typeof parsed.color === 'string' ? { color: parsed.color } : {}),
    ...(cowork !== undefined ? { cowork } : {}),
    ...(defaultPluginSelections !== undefined
      ? { defaultPluginSelections }
      : {}),
  };
}

async function readCoworkWorkspaceExportManifest(
  sourcePath: string,
): Promise<CoworkWorkspaceExportManifest | null> {
  return readFile(join(sourcePath, 'cowork-workspace.json'), 'utf8')
    .then((raw) => parseCoworkWorkspaceExportManifest(raw))
    .catch(() => null);
}

export async function exportProject(
  event: IpcMainInvokeEvent | undefined,
  req: StandaloneProjectExportRequest,
): Promise<StandaloneProjectExportResponse> {
  validateId(req.projectId, 'projectId');
  const workspaceId = resolveCoworkWorkspaceId(req.projectId);
  const [indexEntry, workspaceConfig] = await settleAll([
    readWorkspaceIndexEntry(workspaceId),
    readWorkspaceConfig(workspaceId),
  ]);
  const name = indexEntry?.name ?? workspaceId;

  const chatScopeIds = new Set([
    COWORK_HOME_WORKTREE_ID,
    ...(await listWorkEntryIds(workspaceId)),
  ]);
  for (const family of [
    'chats',
    'chat-archives',
    'chat-journals',
    'chat-storage-manifests',
  ]) {
    const directory = join(getWorkspaceDir(workspaceId), family);
    if (!(await pathIsDirectory(directory))) continue;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const suffix = family === 'chat-journals' ? '.jsonl' : '.json';
      if (
        !entry.isFile() ||
        !entry.name.endsWith(suffix) ||
        entry.name.includes('.conflict-')
      )
        continue;
      const id = entry.name.slice(0, -suffix.length);
      validateId(id, 'scopeId');
      chatScopeIds.add(id);
    }
  }
  const destinationRoot =
    req.destinationPath ??
    (await chooseDirectoryForEvent(event, 'Export standalone project'));
  if (!destinationRoot) {
    throw new Error('Export canceled');
  }
  if (!isAbsolute(destinationRoot)) {
    throw new Error('Destination path must be absolute');
  }

  const folderName = `${slugify(name) || workspaceId}-export`;
  let targetPath = join(destinationRoot, folderName);
  let counter = 2;
  while (true) {
    try {
      await readdir(targetPath);
      targetPath = join(destinationRoot, `${folderName}-${counter++}`);
    } catch {
      break;
    }
  }

  await mkdir(targetPath, { recursive: true });

  const manifest: CoworkWorkspaceExportManifest = {
    version: 2,
    name,
    ...(indexEntry?.color !== undefined ? { color: indexEntry.color } : {}),
    ...(workspaceConfig.cowork !== undefined
      ? { cowork: workspaceConfig.cowork }
      : {}),
    ...(workspaceConfig.defaultPluginSelections !== undefined
      ? { defaultPluginSelections: workspaceConfig.defaultPluginSelections }
      : {}),
  };
  await writeFile(
    join(targetPath, 'cowork-workspace.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  const homeSource =
    workspaceConfig.externalPath ?? getWorkspaceHomeDir(workspaceId);
  if (await pathIsDirectory(homeSource)) {
    await cp(homeSource, join(targetPath, 'home'), { recursive: true });
  }

  await exportChatBundleOnDaemon({
    workspaceId,
    destinationPath: targetPath,
    scopeIds: Array.from(chatScopeIds),
  });
  await exportWorkEntryRegistry(workspaceId, targetPath);
  return { exportedPath: targetPath };
}

function assertInsideWorkspaceDir(workspaceId: string, target: string): void {
  if (!isPathInside(getWorkspaceDir(workspaceId), target)) {
    throw new Error('Invalid import destination path');
  }
}

async function assertImportTreeHasNoSymlinks(source: string): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) {
    throw new Error('Imported project bundles cannot contain symlinks');
  }
  if (!info.isDirectory()) return;
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error('Imported project bundles cannot contain symlinks');
    }
    if (entry.isDirectory()) {
      await assertImportTreeHasNoSymlinks(join(source, entry.name));
    }
  }
}

interface CoworkWorkspaceImportSources {
  transcriptRoot?: string;
  homeSource?: string;
  chatTabsDirSource?: string;
  workEntriesSource?: string;
  chatArchivesDirSource?: string;
  chatTabsSource?: string;
}

async function preflightCoworkWorkspaceContents(
  sources: CoworkWorkspaceImportSources,
): Promise<void> {
  for (const source of [
    ...(sources.transcriptRoot
      ? [
          join(sources.transcriptRoot, 'chat-storage-v2'),
          join(sources.transcriptRoot, 'chat-storage-manifests'),
        ]
      : []),
    sources.chatTabsDirSource,
    sources.workEntriesSource,
    sources.chatArchivesDirSource,
    sources.chatTabsSource,
  ]) {
    if (source && (await pathExists(source))) {
      await assertImportTreeHasNoSymlinks(source);
    }
  }
  const root = sources.transcriptRoot;
  if (root && (await pathIsDirectory(join(root, 'chat-storage-manifests')))) {
    const manifests = await readdir(join(root, 'chat-storage-manifests'), {
      withFileTypes: true,
    });
    for (const entry of manifests)
      if (
        entry.isFile() &&
        entry.name.endsWith('.json') &&
        !entry.name.includes('.backup')
      )
        await new ChatStorageV2(root, entry.name.slice(0, -5)).format();
  }
  if (
    sources.workEntriesSource &&
    (await pathExists(sources.workEntriesSource))
  ) {
    parseWorkEntriesFile(await readFile(sources.workEntriesSource, 'utf8'));
  }
}

async function applyImportedCoworkSettings(
  workspaceId: string,
  manifest: Pick<
    CoworkWorkspaceExportManifest,
    'color' | 'cowork' | 'defaultPluginSelections'
  >,
): Promise<void> {
  if (
    manifest.color === undefined &&
    manifest.cowork === undefined &&
    manifest.defaultPluginSelections === undefined
  ) {
    return;
  }
  await recordCoworkWorkspaceMetadata({
    source: 'bundle_import',
    workspaceId,
    change: { kind: 'import', ...manifest },
  });
}

async function findImportedChatProject(
  workspaceId: string,
): Promise<ChatProjectData> {
  const projects = await listCoworkWorkspacesAsChatProjects();
  const project = projects.find((entry) => entry.id === workspaceId);
  if (!project) {
    throw new Error('Imported project not found after creation');
  }
  return project;
}

const LEGACY_BUNDLE_ROOT_ENTRIES = new Set([
  'project.json',
  'chat-tabs.json',
  'history',
  'workspace',
  'artifacts-index.json',
  '.git',
  '.gitignore',
  'derived',
]);

async function copyLegacyManagedSubdirIfPresent(
  source: string,
  destination: string,
): Promise<void> {
  if (await pathIsDirectory(source)) {
    await cp(source, destination, { recursive: true });
  }
}

async function restoreLegacyWorkspaceHome(
  workspaceId: string,
  sourcePath: string,
): Promise<void> {
  const home = getWorkspaceHomeDir(workspaceId);
  assertInsideWorkspaceDir(workspaceId, home);
  const legacyWorkspaceDir = join(sourcePath, 'workspace');

  await copyLegacyManagedSubdirIfPresent(
    join(legacyWorkspaceDir, 'notes'),
    getCoworkManagedSubdir(home, 'notes'),
  );
  await copyLegacyManagedSubdirIfPresent(
    join(legacyWorkspaceDir, 'prompts'),
    getCoworkManagedSubdir(home, 'prompts'),
  );
  await copyLegacyManagedSubdirIfPresent(
    join(legacyWorkspaceDir, 'attachments'),
    getCoworkManagedSubdir(home, 'attachments'),
  );

  const legacyArtifactsDir = join(legacyWorkspaceDir, 'artifacts');
  if (await pathIsDirectory(legacyArtifactsDir)) {
    await cp(legacyArtifactsDir, home, { recursive: true });
  }

  const legacyArtifactsIndex = join(sourcePath, 'artifacts-index.json');
  if (await pathExists(legacyArtifactsIndex)) {
    await cp(legacyArtifactsIndex, getCoworkArtifactsIndexFilePath(home));
  }

  const rootEntries = await readdir(sourcePath, {
    withFileTypes: true,
  }).catch(() => []);
  for (const entry of rootEntries) {
    if (LEGACY_BUNDLE_ROOT_ENTRIES.has(entry.name)) {
      continue;
    }
    await cp(join(sourcePath, entry.name), join(home, entry.name), {
      recursive: true,
    });
  }
}

export async function importProject(
  event: IpcMainInvokeEvent | undefined,
  req: StandaloneProjectImportRequest,
): Promise<StandaloneProjectImportResponse> {
  const sourcePath =
    req.sourcePath ??
    (await chooseDirectoryForEvent(event, 'Import standalone project'));
  if (!sourcePath) {
    throw new Error('Import canceled');
  }
  if (!isAbsolute(sourcePath)) {
    throw new Error('Source path must be absolute');
  }
  if (!(await pathIsDirectory(sourcePath))) {
    throw new Error('Import source must be an existing directory');
  }

  const manifest = await readCoworkWorkspaceExportManifest(sourcePath);
  const sources: CoworkWorkspaceImportSources = manifest
    ? {
        transcriptRoot: manifest.version === 2 ? sourcePath : undefined,
        homeSource: join(sourcePath, 'home'),
        chatTabsDirSource: join(sourcePath, 'chats'),
        workEntriesSource: workEntryRegistryBundleSource(sourcePath),
        chatArchivesDirSource: join(sourcePath, 'chat-archives'),
      }
    : { chatTabsSource: join(sourcePath, 'chat-tabs.json') };
  await preflightCoworkWorkspaceContents(sources);
  return importProjectThroughDaemon(sourcePath, manifest, sources);
}

async function restoreCoworkWorkspaceFiles(
  workspaceId: string,
  sources: CoworkWorkspaceImportSources,
): Promise<void> {
  const home = getWorkspaceHomeDir(workspaceId);
  assertInsideWorkspaceDir(workspaceId, home);
  if (sources.homeSource && (await pathIsDirectory(sources.homeSource)))
    await cp(sources.homeSource, home, { recursive: true });
  if (
    sources.workEntriesSource &&
    (await pathExists(sources.workEntriesSource))
  )
    await importWorkEntryRegistry(workspaceId, sources.workEntriesSource);
}

async function importProjectThroughDaemon(
  sourcePath: string,
  manifest: CoworkWorkspaceExportManifest | null,
  sources: CoworkWorkspaceImportSources,
): Promise<StandaloneProjectImportResponse> {
  const prepared = await prepareChatBundleOnDaemon({
    sourcePath,
    layout: manifest ? 'bundle' : 'legacy',
    storageClosure: manifest?.version === 2,
  });
  const install: { outcome: BundleInstallOutcome } = {
    outcome: { kind: 'not_sent' },
  };
  let splitRows: CoworkWorkEntryData[] = [];
  let splitWorkspaceId: string | undefined;
  const rollBackSplitRows = async (): Promise<void> => {
    const { outcome } = install;
    if (outcome.kind !== 'not_sent' && outcome.kind !== 'refused') return;
    const committed =
      outcome.kind === 'refused' ? outcome.committed : new Set<string>();
    const rollbackWorkspaceId = splitWorkspaceId;
    if (!rollbackWorkspaceId) return;
    for (const row of splitRows)
      if (!committed.has(row.id))
        await removeInsertedWorkEntryRow(rollbackWorkspaceId, row).catch(
          () => false,
        );
  };
  try {
    return await serializeChatProjectOperation(async () => {
      try {
        return await importIntoNewProject();
      } catch (error) {
        await rollBackSplitRows();
        throw error;
      }
    });
  } catch (error) {
    const { outcome } = install;
    if (outcome.kind === 'not_sent' || outcome.kind === 'refused')
      await discardChatBundleOnDaemon({
        stagingId: prepared.stagingId,
      }).catch(() => undefined);
    throw error;
  }

  async function importIntoNewProject(): Promise<StandaloneProjectImportResponse> {
    let workspaceId: string;
    if (manifest) {
      const created = await createCoworkWorkspace(
        manifest.name,
        manifest.cowork?.createdAt ?? new Date().toISOString(),
      );
      workspaceId = created.id;
      await applyImportedCoworkSettings(workspaceId, manifest);
    } else {
      const legacyProjectFile = await readFile(
        join(sourcePath, 'project.json'),
        'utf8',
      )
        .then((raw) => parseImportedStandaloneProjectFile(raw))
        .catch(() => null);
      const created = await createCoworkWorkspace(
        legacyProjectFile?.name.trim() || basename(sourcePath),
        legacyProjectFile?.createdAt ?? new Date().toISOString(),
      );
      workspaceId = created.id;
      if (legacyProjectFile)
        await applyImportedCoworkSettings(workspaceId, {
          ...(legacyProjectFile.color !== undefined
            ? { color: legacyProjectFile.color }
            : {}),
          cowork: {
            createdAt: legacyProjectFile.createdAt,
            description: legacyProjectFile.description,
            defaultModel: legacyProjectFile.defaultModel,
            defaultPresetId: legacyProjectFile.defaultPresetId,
            presets: legacyProjectFile.presets,
            archiveRetentionDays:
              legacyProjectFile.settings?.archiveRetentionDays,
          },
        });
      await restoreLegacyWorkspaceHome(workspaceId, sourcePath);
    }
    await restoreCoworkWorkspaceFiles(workspaceId, sources);
    splitWorkspaceId = workspaceId;
    splitRows = await appendWorkEntryRowsReportingInserted(
      workspaceId,
      prepared.homeChats.map(({ chatId, createdAt }) => ({
        id: homeChatWorkEntryId(workspaceId, chatId),
        createdAt,
      })),
    );
    const installed = await saveReturningChatsWithChoices(
      workspaceId,
      undefined,
      (choices) =>
        installChatBundleOnDaemon({
          stagingId: prepared.stagingId,
          workspaceId,
          ...(choices ? { mcpChoices: bundleMcpChoices(choices) } : {}),
        }).then(
          (result) => {
            install.outcome = { kind: 'installed' };
            return result;
          },
          (error: unknown) => {
            install.outcome =
              error instanceof CanopyOutcomeUnknownError
                ? { kind: 'uncertain' }
                : { kind: 'refused', committed: committedWorkEntries(error) };
            throw error;
          },
        ),
    );
    if (installed.workEntries.length > 0)
      await appendWorkEntryRowsReportingInserted(
        workspaceId,
        installed.workEntries,
      );
    await rebuildHistoryIndex(workspaceId);
    return { project: await findImportedChatProject(workspaceId) };
  }
}

type BundleInstallOutcome =
  | { kind: 'not_sent' }
  | { kind: 'uncertain' }
  | { kind: 'installed' }
  | { kind: 'refused'; committed: ReadonlySet<string> };

function committedWorkEntries(error: unknown): ReadonlySet<string> {
  if (!(error instanceof CanopyOperationError)) return new Set();
  const details = error.payload.details;
  const ids =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? Reflect.get(details, 'committedWorkEntryIds')
      : undefined;
  return new Set(
    Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === 'string')
      : [],
  );
}

export function registerStandaloneChatHandlers(): void {
  registerIpcHandler<[string?], void>(
    IPC_CHANNELS.standaloneChatInit,
    async (_event, projectId) => initStandaloneChat(projectId),
  );

  registerIpcHandler<[string?], StandaloneChatListResponse>(
    IPC_CHANNELS.standaloneChatList,
    async (_event, projectId) => {
      const resolvedProjectId = resolveChatProjectId(projectId);
      validateId(resolvedProjectId, 'projectId');
      const rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;
      if (
        resolveCoworkWorkspaceId(resolvedProjectId) === resolvedProjectId &&
        (routesBotChatRead(resolvedProjectId) ||
          routesCoworkHistoryRead(resolvedProjectId)) &&
        evaluateStorageWrite('chat_history_legacy', 'daemon', rows).allowed
      ) {
        return listBotHistoryOnDaemon({
          projectId: resolvedProjectId,
          worktreeId: legacyArchiveWorktreeId(resolvedProjectId),
        });
      }
      return listChats(resolvedProjectId);
    },
  );

  registerIpcHandler<
    [StandaloneArchiveReadRequest],
    StandaloneArchiveReadResponse
  >(IPC_CHANNELS.standaloneChatReadArchive, async (event, req) => {
    validateId(req.projectId, 'projectId');
    validateId(req.chatId, 'chatId');
    return standaloneArchiveForWindow(event.sender, await readArchive(req));
  });

  registerIpcHandler<
    [StandaloneArchiveResumeRequest],
    StandaloneArchiveResumeResponse
  >(IPC_CHANNELS.standaloneChatResumeArchive, async (_event, req) => {
    validateId(req.projectId, 'projectId');
    validateId(req.chatId, 'chatId');
    const response = await resumeArchive(req);
    recordStandaloneFeatureTelemetry({
      action: 'resume_archive',
      projectId: req.projectId,
      itemKind: 'chat',
    });
    return response;
  });
}
