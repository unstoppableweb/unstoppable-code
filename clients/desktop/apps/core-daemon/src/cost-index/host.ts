import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { KeyedAsyncLock } from '@canopy/core-runtime/node/keyed-async-lock';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeRowFor,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  costPipelineRunStatus,
  readPipelineRunFacts,
} from '@canopy/desktop-shared/lib/cost-read/read-model';
import type {
  CostChatIdentity,
  CostIndexHost,
  CostScopeLocation,
} from '@canopy/desktop-shared/lib/cost-read/types';
import {
  listArchivedContainerManifestsIn,
  readArchivedContainerManifestFile,
} from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import { listExecutionSummaries } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { chatDisplayLabel } from '@canopy/protocol';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  costScopeKey,
  type CostPipelineRunStatus,
  type CostScopeRef,
} from '@canopy/protocol/cost-view';
import { costIndexLayout, type CostIndexLayout } from './layout';

/*
 * CAN-9905: the cost index's host in core-daemon. Every fact it needs is read
 * from the data root, read-only: the audit day files, the worktree rows and
 * work-entry registries (an entry's incarnation), the archived container
 * manifests and chat files (a retained scope's), the committed chat indexes
 * (or a v1 scope's legacy tab files) and the workflow execution states. What
 * only Electron main holds, a chat's live runtime and proxy account labels,
 * main adds to the views it routes; the index never stores either.
 */

export interface DaemonCostIndexHostOptions {
  readonly dataRoot: string;
  /** Reads one execution state from an executions directory, null when missing. */
  readonly loadExecutionState: (
    executionId: string,
    executionsDir: string,
  ) => ReturnType<Parameters<typeof readPipelineRunFacts>[2]>;
  readonly now?: () => Date;
}

export interface DaemonCostIndexHost extends CostIndexHost {
  readonly layout: CostIndexLayout;
  /** `<dataRoot>/{workspaces,app-workspaces}/<projectId>`, as main files it. */
  chatRoot(projectId: string): Promise<string>;
  /** An archived container's folder under its project's chat root. */
  containerDir(projectId: string, containerId: string): Promise<string>;
  /** Null only for a missing manifest. An unreadable owner cannot authorize deletion. */
  readManifest(
    projectId: string,
    containerId: string,
  ): Promise<ArchivedContainerManifest | null>;
  /** Projects whose archived containers the index keeps cost for. */
  listProjectIds(): Promise<readonly string[]>;
}

const RUNNING_TURN_STATES = new Set(['running', 'starting']);
const DEFAULT_RETENTION_DAYS = 7;

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: object, key: string): string | undefined {
  const field: unknown = Reflect.get(value, key);
  return typeof field === 'string' ? field : undefined;
}

/** A persisted tab's identity; `running` is the persisted turn only. */
function identityOf(
  tab: object,
  state: CostChatIdentity['state'],
): CostChatIdentity | null {
  const chatId = stringField(tab, 'id');
  if (chatId === undefined || chatId.length === 0) return null;
  const createdAt = stringField(tab, 'createdAt');
  const terminal: unknown = Reflect.get(tab, 'claudeTerminal');
  const turnState =
    typeof terminal === 'object' && terminal !== null
      ? stringField(terminal, 'turnState')
      : undefined;
  return {
    chatId,
    label: chatDisplayLabel({
      title: stringField(tab, 'title'),
      description: stringField(tab, 'description'),
      fallback: chatId,
    }),
    state,
    running: state === 'open' && RUNNING_TURN_STATES.has(turnState ?? 'idle'),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (isMissing(error)) return null;
    // A damaged file reads as empty; its owner repairs it.
    return null;
  }
}

/** `{ tabs: [...] }` and `{ archived: [{ tab }] }`, as v1 and archives store them. */
async function readLegacyChatFiles(
  tabsPath: string,
  archivesPath: string,
): Promise<readonly CostChatIdentity[]> {
  const [tabs, archives] = await Promise.all([
    readJsonFile(tabsPath),
    readJsonFile(archivesPath),
  ]);
  const identities: CostChatIdentity[] = [];
  if (isRecord(tabs) && Array.isArray(tabs.tabs)) {
    for (const tab of tabs.tabs) {
      if (!isRecord(tab)) continue;
      const identity = identityOf(tab, 'open');
      if (identity !== null) identities.push(identity);
    }
  }
  if (isRecord(archives) && Array.isArray(archives.archived)) {
    for (const entry of archives.archived) {
      if (!isRecord(entry) || !isRecord(entry.tab)) continue;
      const identity = identityOf(entry.tab, 'archived');
      if (identity !== null) identities.push(identity);
    }
  }
  return identities;
}

/** An entry's `createdAt` in a work-entry registry, or undefined. */
async function workEntryCreatedAt(
  chatRoot: string,
  worktreeId: string,
): Promise<string | undefined> {
  const file = await readJsonFile(join(chatRoot, 'work-entries.json'));
  if (!isRecord(file) || !Array.isArray(file.entries)) return undefined;
  for (const entry of file.entries) {
    if (isRecord(entry) && entry.id === worktreeId) {
      return typeof entry.createdAt === 'string' ? entry.createdAt : undefined;
    }
  }
  return undefined;
}

export function createDaemonCostIndexHost(
  options: DaemonCostIndexHostOptions,
): DaemonCostIndexHost {
  const { dataRoot, loadExecutionState } = options;
  const layout = costIndexLayout(dataRoot);
  const workspacesRoot = join(dataRoot, 'workspaces');
  const appWorkspacesRoot = join(dataRoot, 'app-workspaces');
  const auditDirectory = join(dataRoot, 'agent-observability', 'audit');
  const executionsDir = join(dataRoot, 'pipeline-executions');
  const index = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).index(() => undefined);
  const retainedLocks = new KeyedAsyncLock();

  const isIndexedWorkspace = async (projectId: string): Promise<boolean> => {
    try {
      return (await index.read()).entries.some(
        (entry) => entry.id === projectId,
      );
    } catch {
      return false;
    }
  };

  /** Electron main's isAppManagedChatWorkspace over the daemon's own reads. */
  const isAppManaged = async (projectId: string): Promise<boolean> => {
    if (
      isBotProjectId(projectId) ||
      projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID
    )
      return true;
    if (
      projectId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
      projectId !== CODE_REVIEW_CHAT_PROJECT_ID &&
      projectId !== PIPELINE_EDITOR_PROJECT_ID
    )
      return false;
    return !(await isIndexedWorkspace(projectId));
  };

  const chatRoot = async (projectId: string): Promise<string> => {
    if (!isValidId(projectId)) throw new Error('Invalid cost project');
    return join(
      (await isAppManaged(projectId)) ? appWorkspacesRoot : workspacesRoot,
      projectId,
    );
  };

  const containerDir = async (
    projectId: string,
    containerId: string,
  ): Promise<string> => {
    if (!isValidId(containerId)) throw new Error('Invalid cost container');
    return join(await chatRoot(projectId), 'archived-containers', containerId);
  };

  const readManifest = async (
    projectId: string,
    containerId: string,
  ): Promise<ArchivedContainerManifest | null> => {
    try {
      return await readArchivedContainerManifestFile(
        projectId,
        containerId,
        join(await containerDir(projectId, containerId), 'container.json'),
      );
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const listProjectIds = async (): Promise<readonly string[]> => {
    // The default Bot only: the only Bot until the Bot registry lists the rest.
    const projectIds = [APP_ADVISOR_PROJECT_ID];
    try {
      for (const entry of await readdir(workspacesRoot, {
        withFileTypes: true,
      })) {
        if (entry.isDirectory() && /^[a-z0-9][a-z0-9-]*$/.test(entry.name))
          projectIds.push(entry.name);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return projectIds;
  };

  const resolveScope = async (
    scope: CostScopeRef,
  ): Promise<CostScopeLocation | null> => {
    if (!isValidId(scope.projectId)) throw new Error('Invalid cost project');
    if (scope.kind === 'retained') {
      if (!isValidId(scope.containerId))
        throw new Error('Invalid cost container');
      const manifest = await readManifest(scope.projectId, scope.containerId);
      if (manifest === null) return null;
      return {
        scope,
        directory: layout.retainedDir(scope.projectId, scope.containerId),
        incarnation: manifest.createdAt,
        createdAt: manifest.createdAt,
      };
    }
    if (!isValidId(scope.worktreeId)) throw new Error('Invalid cost entry');
    const root = await chatRoot(scope.projectId);
    const createdAt = isBotProjectId(scope.projectId)
      ? await workEntryCreatedAt(root, scope.worktreeId)
      : (worktreeRowFor(scope.projectId, scope.worktreeId)?.createdAt ??
        (await workEntryCreatedAt(root, scope.worktreeId)));
    if (createdAt === undefined || createdAt === null) return null;
    const storageKey = worktreeStorageKey(scope.projectId, scope.worktreeId);
    return {
      scope,
      directory: layout.entryDir(scope.projectId, storageKey),
      incarnation: createdAt,
      createdAt,
    };
  };

  const listRetainedScopes = async (): Promise<
    readonly CostScopeLocation[]
  > => {
    const scopes: CostScopeLocation[] = [];
    for (const projectId of await listProjectIds()) {
      const root = await chatRoot(projectId);
      const manifests = await listArchivedContainerManifestsIn(
        projectId,
        () => join(root, 'archived-containers'),
        async (id, containerId) => {
          const manifest = await readManifest(id, containerId);
          if (manifest === null) throw new Error('Unreadable manifest');
          return manifest;
        },
      );
      for (const manifest of manifests) {
        scopes.push({
          scope: { kind: 'retained', projectId, containerId: manifest.id },
          directory: layout.retainedDir(projectId, manifest.id),
          incarnation: manifest.createdAt,
          createdAt: manifest.createdAt,
        });
      }
    }
    return scopes;
  };

  const readChats = async (
    scope: CostScopeRef,
  ): Promise<readonly CostChatIdentity[]> => {
    const root =
      scope.kind === 'retained'
        ? await containerDir(scope.projectId, scope.containerId)
        : await chatRoot(scope.projectId);
    const key =
      scope.kind === 'entry'
        ? worktreeStorageKey(scope.projectId, scope.worktreeId)
        : null;
    const paths =
      key === null
        ? {
            tabs: join(root, 'chats.json'),
            archives: join(root, 'chat-archives.json'),
            journal: join(root, 'chat-journal.jsonl'),
          }
        : {
            tabs: join(root, 'chats', `${key}.json`),
            archives: join(root, 'chat-archives', `${key}.json`),
            journal: join(root, 'chat-journals', `${key}.jsonl`),
          };
    let committed: Awaited<ReturnType<typeof readCommittedChatIndexes>>;
    try {
      committed = await readCommittedChatIndexes(
        paths,
        scope.kind === 'retained'
          ? { containerDir: root, containerId: scope.containerId }
          : undefined,
      );
    } catch {
      // Sealed, newer or damaged chat storage: no chat rows, never a write.
      return [];
    }
    if (committed === null)
      return readLegacyChatFiles(paths.tabs, paths.archives);
    return [
      ...committed.live.tabs.flatMap((tab) => identityOf(tab, 'open') ?? []),
      ...committed.archive.archived.flatMap(
        (entry) => identityOf(entry.tab, 'archived') ?? [],
      ),
    ];
  };

  const readPipelineRun: CostIndexHost['readPipelineRun'] = async (
    scope,
    executionId,
  ) => {
    const directory =
      scope.kind === 'retained'
        ? join(
            await containerDir(scope.projectId, scope.containerId),
            'pipeline-executions',
          )
        : executionsDir;
    return readPipelineRunFacts(scope, executionId, (id) =>
      loadExecutionState(id, directory),
    );
  };

  const readPipelineRunStates: NonNullable<
    CostIndexHost['readPipelineRunStates']
  > = async (scope) => {
    const states = new Map<
      string,
      { status: CostPipelineRunStatus; pipelineName?: string }
    >();
    if (scope.kind !== 'entry') return states;
    for (const summary of await listExecutionSummaries(executionsDir)) {
      if (
        summary.project_id !== scope.projectId ||
        summary.worktree_id !== scope.worktreeId
      )
        continue;
      const pipelineName = summary.pipeline_name.trim();
      states.set(summary.id, {
        status: costPipelineRunStatus(summary.status),
        ...(pipelineName ? { pipelineName } : {}),
      });
    }
    return states;
  };

  const retentionDays = async (): Promise<number> => {
    const preferences = await readJsonFile(join(dataRoot, 'preferences.json'));
    const value = isRecord(preferences)
      ? preferences.auditRetentionDays
      : undefined;
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.round(value)
      : DEFAULT_RETENTION_DAYS;
  };

  return {
    layout,
    chatRoot,
    containerDir,
    readManifest,
    listProjectIds,
    auditDirectory: () => auditDirectory,
    checkpointPath: () => layout.checkpointPath,
    resolveScope,
    listRetainedScopes,
    // The daemon is the only writer of the retained folders, so the lock is
    // its own: one retained scope's writes run one at a time.
    withRetainedLock: <T>(
      scope: CostScopeRef,
      action: () => Promise<T>,
    ): Promise<T> =>
      scope.kind === 'retained'
        ? retainedLocks.run(costScopeKey(scope), action)
        : action(),
    readChats,
    readPipelineRun,
    readPipelineRunStates,
    retentionDays,
    // Electron main flushes its audit buffer before it calls a refresh or an
    // archive; the daemon has no buffer of its own.
    flush: () => Promise.resolve(),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
}
