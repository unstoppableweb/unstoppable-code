import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  ArchiveContainerListResultSchema,
  CanopyErrorPayloadSchema,
  CoreArchiveContainerRestoreResultSchema,
  CanopyStreamCursorSchema,
  CORE_CHAT_TASK_LIST_MAX_WORKTREE_IDS,
  CoreChatLifecycleResultSchema,
  CoreChatTaskEventsItemSchema,
  CoreChatTaskListResultSchema,
  CoreWorkspaceDeleteResultSchema,
  CoreWorkspaceListResultSchema,
  CoreWorkspaceReorderResultSchema,
  CoreWorkspaceUpdateResultSchema,
  isCanopySnapshotRequiredError,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type CoreChatTask,
} from '@canopy/protocol/canopy-core';
import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from './invoker';
import { createKeyedWriteHistory } from './keyed-write-outcome';
import {
  CoreCoworkOutcomeUnknownError,
  isUnknownWriteError,
} from './unknown-outcome';

export type CoreCoworkStatus = 'disabled' | 'offline' | 'online';

export interface CoreCoworkProjectPatch {
  readonly name?: string;
  readonly color?: string;
  readonly hostModeEnabled?: boolean;
  readonly hostPorts?: readonly number[];
  readonly egressAllowedHosts?: readonly string[];
}

export interface CoreCoworkProjectSaved {
  readonly warnings: readonly string[];
  readonly revision: number | undefined;
}

export interface CoreCoworkProject {
  key: string;
  workspaceId: string;
  name: string;
  kind: 'cowork' | 'git';
  color?: string;
  ownerOrganizationId: string | null;
  revision?: number;
  deletionRetentionDays?: number;
}

export interface CoreCoworkArchivedTask {
  archiveId: string;
  revision: number;
  worktreeId: string;
  title: string;
  archivedAt: string;
  state: 'archived' | 'deleted';
  expiresAt: string | null;
}

export interface CoreCoworkTask {
  key: string;
  workspaceId: string;
  worktreeId: string;
  title: string;
  state: string;
  updatedAt: string;
  creation?: 'pending' | 'failed' | 'unknown';
  creationError?: string;
  deleted?: true;
}

export interface CoreCoworkTaskStart {
  readonly task: CoreCoworkTask;
  readonly created: Promise<CoreCoworkTask>;
}

export interface CoreCoworkState {
  status: CoreCoworkStatus;
  generation: number;
  projects: readonly CoreCoworkProject[];
  tasksByProject: Readonly<Record<string, readonly CoreCoworkTask[]>>;
  offlineReason: CanopyErrorPayload['kind'] | null;
  listed: {
    readonly projects: readonly CoreCoworkProject[];
    readonly tasksByProject: Readonly<
      Record<string, readonly CoreCoworkTask[]>
    >;
  };
  connect(invoker: CoreCoworkInvoker): Promise<void>;
  disconnect(reason: 'disabled' | 'offline'): void;
  createTask(workspaceId: string, title?: string): Promise<CoreCoworkTask>;
  beginTask(workspaceId: string, title?: string): CoreCoworkTaskStart;
  retryTask(workspaceId: string, worktreeId: string): Promise<CoreCoworkTask>;
  keepDeletedTask(workspaceId: string, worktreeId: string, title: string): void;
  forgetTask(workspaceId: string, worktreeId: string): void;
  taskCreation(
    workspaceId: string,
    worktreeId: string,
  ): Promise<CoreCoworkTask> | undefined;
  archiveTask(workspaceId: string, worktreeId: string): Promise<void>;
  deleteTask(workspaceId: string, worktreeId: string): Promise<void>;
  listArchivedTasks(
    workspaceId: string,
  ): Promise<readonly CoreCoworkArchivedTask[]>;
  restoreTask(
    workspaceId: string,
    task: Pick<CoreCoworkArchivedTask, 'archiveId' | 'revision' | 'worktreeId'>,
  ): Promise<void>;
  reorderProjects(
    activeWorkspaceId: string,
    overWorkspaceId: string,
    visibleWorkspaceIds: readonly string[],
  ): Promise<void>;
  updateProject(
    workspaceId: string,
    patch: CoreCoworkProjectPatch,
    options?: { readonly expectedRevision?: number },
  ): Promise<CoreCoworkProjectSaved>;
  deleteProject(workspaceId: string): Promise<void>;
}

const AUTHORITY = 'web-core';
const TASK_REREAD_COALESCE_MS = 250;
const PAGE_SIZE = 500;

const projectKey = (workspaceId: string): string =>
  `${AUTHORITY}:${workspaceId}`;
const taskKey = (workspaceId: string, worktreeId: string): string =>
  `${AUTHORITY}:${workspaceId}:${worktreeId}`;

const REREAD_RETRIES = 3;
const REREAD_RETRY_MS = 1_000;

export const RECONNECT_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 5_000, 10_000, 30_000,
];

export interface CoreCoworkStoreOptions {
  readonly reconnect?: () => CoreCoworkInvoker | null;
  readonly repositoryTasks?: boolean;
}

class StaleGenerationError extends Error {}

function isRetryableRead(error: unknown): boolean {
  return (
    error instanceof CoreCoworkRequestError &&
    error.payload.retry.kind !== 'never'
  );
}

function retryDelayMs(error: unknown): number {
  if (!(error instanceof CoreCoworkRequestError)) return 0;
  const { retry } = error.payload;
  return retry.kind === 'never' ? 0 : (retry.delayMs ?? 0);
}

type Frame =
  | { kind: 'item'; cursor: CanopyStreamCursor; item: unknown }
  | { kind: 'end'; error: CanopyErrorPayload | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function toFrame(value: unknown): Frame {
  if (isRecord(value) && value.kind === 'item') {
    const cursor = CanopyStreamCursorSchema.safeParse(value.cursor);
    if (cursor.success)
      return { kind: 'item', cursor: cursor.data, item: value.item };
  }
  if (isRecord(value) && value.kind === 'end') {
    const error = CanopyErrorPayloadSchema.safeParse(value.error);
    return { kind: 'end', error: error.success ? error.data : null };
  }
  return {
    kind: 'end',
    error: {
      kind: 'internal',
      message: 'The task stream sent an invalid frame.',
      retry: { kind: 'never' },
    },
  };
}

function isAfter(
  cursor: CanopyStreamCursor,
  applied: CanopyStreamCursor | null,
): boolean {
  return (
    applied === null ||
    cursor.daemonEpoch !== applied.daemonEpoch ||
    cursor.sequence > applied.sequence
  );
}

function toTask(task: CoreChatTask): CoreCoworkTask {
  return {
    key: taskKey(task.workspaceId, task.worktreeId),
    workspaceId: task.workspaceId,
    worktreeId: task.worktreeId,
    title: task.title,
    state: task.state,
    updatedAt: task.updatedAt,
  };
}

function newestFirst(tasks: readonly CoreCoworkTask[]): CoreCoworkTask[] {
  return [...tasks].sort(
    (a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.worktreeId.localeCompare(b.worktreeId),
  );
}

function withoutCreation(task: CoreCoworkTask): CoreCoworkTask {
  return {
    key: task.key,
    workspaceId: task.workspaceId,
    worktreeId: task.worktreeId,
    title: task.title,
    state: task.state,
    updatedAt: task.updatedAt,
  };
}

function withLocalTasks(
  listed: readonly CoreCoworkTask[],
  previous: readonly CoreCoworkTask[] | undefined,
): CoreCoworkTask[] {
  const local = (previous ?? []).filter(
    (task) =>
      task.deleted === true ||
      (task.creation !== undefined &&
        !listed.some((each) => each.key === task.key)),
  );
  return [
    ...local,
    ...listed.filter((task) => !local.some((each) => each.key === task.key)),
  ];
}

interface TaskListing {
  readonly tasks: CoreCoworkTask[];
  readonly recheck: readonly string[] | undefined;
}

const EMPTY = {
  projects: [],
  tasksByProject: {},
  offlineReason: null,
  listed: { projects: [], tasksByProject: {} },
} satisfies Pick<
  CoreCoworkState,
  'projects' | 'tasksByProject' | 'offlineReason' | 'listed'
>;

export function createCoreCoworkStore(
  options: CoreCoworkStoreOptions = {},
): StoreApi<CoreCoworkState> {
  let invoker: CoreCoworkInvoker | null = null;
  let stream: CoreCoworkStream | null = null;
  let appliedCursor: CanopyStreamCursor | null = null;
  let rereadTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingRereads = new Map<string, ReadonlySet<string> | 'all'>();
  const rechecks = new Map<string, readonly string[]>();
  let pendingResync = false;
  let failedRereads = 0;
  let refreshQueue: Promise<void> = Promise.resolve();
  const creations = new Map<string, Promise<CoreCoworkTask>>();
  const unknownCreations = createKeyedWriteHistory();
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnects = 0;

  const store = createStore<CoreCoworkState>()((set, get) => {
    const assertCurrent = (generation: number): void => {
      if (get().generation !== generation) throw new StaleGenerationError();
    };

    const call = async (
      generation: number,
      method: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      if (!invoker) throw new StaleGenerationError();
      const reply = await invoker.request(method, params);
      assertCurrent(generation);
      if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
      return reply.value;
    };

    const serialized = (work: () => Promise<void>): Promise<void> => {
      const run = refreshQueue.then(work);
      refreshQueue = run.catch(() => undefined);
      return run;
    };

    const releaseConnection = (): void => {
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      refreshQueue = Promise.resolve();
      creations.clear();
      if (rereadTimer !== null) clearTimeout(rereadTimer);
      rereadTimer = null;
      pendingRereads.clear();
      pendingResync = false;
      rechecks.clear();
      failedRereads = 0;
      appliedCursor = null;
      const open = stream;
      stream = null;
      invoker = null;
      if (open) void open.close().catch(() => undefined);
    };

    const listTasks = async (
      generation: number,
      workspaceId: string,
    ): Promise<TaskListing> => {
      const tasks: CoreCoworkTask[] = [];
      let recheck: readonly string[] | undefined = [];
      let cursor: string | null = null;
      do {
        const value = await call(generation, 'core.chat.task.list', {
          scope: { workspaceId },
          pageSize: PAGE_SIZE,
          ...(cursor === null ? {} : { cursor }),
        });
        const page = CoreChatTaskListResultSchema.parse(value);
        tasks.push(...page.items.map(toTask));
        recheck = recheck &&
          page.recheckWorktreeIds && [...recheck, ...page.recheckWorktreeIds];
        cursor = page.nextCursor;
      } while (cursor !== null);
      return { tasks: newestFirst(tasks), recheck };
    };

    const keepRecheck = (
      workspaceId: string,
      recheck: TaskListing['recheck'],
    ): void => {
      if (recheck === undefined) rechecks.delete(workspaceId);
      else rechecks.set(workspaceId, recheck);
    };

    const readChangedTasks = async (
      generation: number,
      workspaceId: string,
      changed: ReadonlySet<string>,
    ): Promise<TaskListing | null> => {
      const recheck = rechecks.get(workspaceId);
      if (recheck === undefined) return null;
      const asked = new Set([...changed, ...recheck]);
      if (asked.size > CORE_CHAT_TASK_LIST_MAX_WORKTREE_IDS) return null;
      let value: unknown;
      try {
        value = await call(generation, 'core.chat.task.list', {
          scope: { workspaceId, worktreeIds: [...asked] },
          pageSize: PAGE_SIZE,
        });
      } catch (error) {
        if (
          error instanceof CoreCoworkRequestError &&
          error.payload.kind === 'invalid_argument'
        )
          return null;
        throw error;
      }
      const page = CoreChatTaskListResultSchema.parse(value);
      if (
        page.visibleWorktreeIds === undefined ||
        page.recheckWorktreeIds === undefined
      )
        return null;
      const visible = new Set(page.visibleWorktreeIds);
      const returned = new Set(page.items.map((task) => task.worktreeId));
      const listed = get().listed.tasksByProject[projectKey(workspaceId)] ?? [];
      const tasks = newestFirst([
        ...listed.filter(
          ({ worktreeId }) =>
            visible.has(worktreeId) && !returned.has(worktreeId),
        ),
        ...page.items.map(toTask),
      ]);
      return tasks.length === visible.size
        ? { tasks, recheck: page.recheckWorktreeIds }
        : null;
    };

    const listProjects = async (
      generation: number,
    ): Promise<CoreCoworkProject[]> => {
      const projects: CoreCoworkProject[] = [];
      let cursor: string | null = null;
      do {
        const value = await call(generation, 'core.workspace.list', {
          pageSize: PAGE_SIZE,
          ...(cursor === null ? {} : { cursor }),
        });
        const page = CoreWorkspaceListResultSchema.parse(value);
        for (const workspace of page.items) {
          projects.push({
            key: projectKey(workspace.workspaceId),
            workspaceId: workspace.workspaceId,
            name: workspace.name,
            kind: workspace.kind,
            ...(workspace.color === undefined
              ? {}
              : { color: workspace.color }),
            ownerOrganizationId: workspace.ownerOrganizationId ?? null,
            ...(workspace.revision === undefined
              ? {}
              : { revision: workspace.revision }),
            ...(workspace.deletionRetentionDays === undefined
              ? {}
              : { deletionRetentionDays: workspace.deletionRetentionDays }),
          });
        }
        cursor = page.nextCursor;
      } while (cursor !== null);
      return projects;
    };

    const listsTasks = (kind: string): boolean =>
      kind === 'cowork' || options.repositoryTasks === true;

    const relistAll = async (generation: number): Promise<void> => {
      const projects = await listProjects(generation);
      const lists = await Promise.all(
        projects.map((project) =>
          listsTasks(project.kind)
            ? listTasks(generation, project.workspaceId)
            : Promise.resolve<TaskListing>({ tasks: [], recheck: undefined }),
        ),
      );
      assertCurrent(generation);
      const tasksByProject: Record<string, readonly CoreCoworkTask[]> = {};
      const listedTasks: Record<string, readonly CoreCoworkTask[]> = {};
      projects.forEach((project, index) => {
        const { tasks = [], recheck } = lists[index] ?? {};
        keepRecheck(project.workspaceId, recheck);
        listedTasks[project.key] = tasks;
        tasksByProject[project.key] = withLocalTasks(
          tasks,
          get().tasksByProject[project.key],
        );
      });
      set({
        projects,
        tasksByProject,
        listed: { projects, tasksByProject: listedTasks },
      });
    };

    const rereadProject = async (
      generation: number,
      workspaceId: string,
      changed: ReadonlySet<string> | 'all' = 'all',
    ): Promise<void> => {
      const key = projectKey(workspaceId);
      const merged =
        changed === 'all'
          ? null
          : await readChangedTasks(generation, workspaceId, changed);
      const { tasks, recheck } =
        merged ?? (await listTasks(generation, workspaceId));
      if (!get().projects.some((project) => project.key === key)) return;
      keepRecheck(workspaceId, recheck);
      const { listed } = get();
      set({
        tasksByProject: {
          ...get().tasksByProject,
          [key]: withLocalTasks(tasks, get().tasksByProject[key]),
        },
        listed: {
          ...listed,
          tasksByProject: { ...listed.tasksByProject, [key]: tasks },
        },
      });
    };

    const retireTask = async (
      workspaceId: string,
      worktreeId: string,
      change: {
        readonly method: 'core.chat.archive' | 'core.chat.delete';
        readonly action: Record<string, unknown>;
        readonly failure: string;
        readonly unknown: string;
      },
    ): Promise<void> => {
      const generation = get().generation;
      if (get().status !== 'online')
        throw new Error('Cloud chats are offline.');
      const commandId = globalThis.crypto.randomUUID();
      const key = projectKey(workspaceId);
      let value: unknown;
      try {
        value = await call(generation, change.method, {
          projectId: workspaceId,
          worktreeId,
          commandId,
          _meta: { idempotencyKey: commandId },
          action: change.action,
        });
      } catch (error) {
        if (!isUnknownWriteError(error)) throw error;
        const read = await serialized(() =>
          rereadProject(generation, workspaceId),
        ).then(
          () => true,
          () => false,
        );
        if (!read) {
          queueReread(workspaceId, 'all');
          scheduleReread(generation);
          throw new CoreCoworkOutcomeUnknownError(change.unknown);
        }
        if (
          get().tasksByProject[key]?.some(
            (task) => task.worktreeId === worktreeId,
          ) !== false
        )
          throw new Error(change.failure);
        return;
      }
      const result = CoreChatLifecycleResultSchema.parse(value);
      if (
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied' &&
        result.outcome !== 'not_found'
      )
        throw new Error(result.reason ?? change.failure);
      const tasks = get().tasksByProject[key];
      if (tasks !== undefined)
        set({
          tasksByProject: {
            ...get().tasksByProject,
            [key]: tasks.filter((task) => task.worktreeId !== worktreeId),
          },
        });
      await serialized(() => rereadProject(generation, workspaceId)).catch(
        () => undefined,
      );
    };

    const patchTask = (
      task: CoreCoworkTask,
      patch: {
        readonly creation: CoreCoworkTask['creation'];
        readonly creationError: string | undefined;
      },
    ): void => {
      const key = projectKey(task.workspaceId);
      const tasks = get().tasksByProject[key];
      if (!tasks?.some((each) => each.key === task.key)) return;
      set({
        tasksByProject: {
          ...get().tasksByProject,
          [key]: tasks.map((each) => {
            if (each.key !== task.key) return each;
            return {
              ...withoutCreation(each),
              ...(patch.creation === undefined
                ? {}
                : { creation: patch.creation }),
              ...(patch.creationError === undefined
                ? {}
                : { creationError: patch.creationError }),
            };
          }),
        },
      });
    };

    const createChat = async (
      generation: number,
      task: CoreCoworkTask,
    ): Promise<void> => {
      const commandId = globalThis.crypto.randomUUID();
      const value = await call(generation, 'core.chat.create', {
        projectId: task.workspaceId,
        worktreeId: task.worktreeId,
        commandId,
        _meta: { idempotencyKey: commandId },
        action: {
          type: 'chat.create_tab',
          tabId: task.worktreeId,
          ...(task.title === '' ? {} : { title: task.title }),
        },
      });
      const result = CoreChatLifecycleResultSchema.parse(value);
      if (result.outcome !== 'applied' && result.outcome !== 'already_applied')
        throw new Error(result.reason ?? 'The cloud chat was not created.');
    };

    const settleCreation = (task: CoreCoworkTask): Promise<CoreCoworkTask> => {
      const generation = get().generation;
      patchTask(task, { creation: 'pending', creationError: undefined });
      const run = (async (): Promise<CoreCoworkTask> => {
        await createChat(generation, task);
        unknownCreations.settle(task.key);
        await serialized(() =>
          rereadProject(generation, task.workspaceId),
        ).catch((error: unknown) => {
          if (error instanceof StaleGenerationError) throw error;
          queueReread(task.workspaceId, 'all');
          scheduleReread(generation);
        });
        const listed = get().tasksByProject[projectKey(task.workspaceId)]?.find(
          (each) => each.key === task.key,
        );
        if (listed !== undefined && listed.creation === undefined)
          return listed;
        patchTask(task, { creation: undefined, creationError: undefined });
        return withoutCreation(task);
      })();
      creations.set(task.key, run);
      run.then(
        () => {
          if (creations.get(task.key) === run) creations.delete(task.key);
        },
        (error: unknown) => {
          if (creations.get(task.key) !== run) return;
          creations.delete(task.key);
          if (get().generation !== generation) return;
          const shown = get().tasksByProject[
            projectKey(task.workspaceId)
          ]?.find((each) => each.key === task.key);
          if (shown?.creation !== 'pending') return;
          if (
            isUnknownWriteError(error) ||
            unknownCreations.wasUnknown(task.key)
          ) {
            unknownCreations.markUnknown(task.key);
            patchTask(task, { creation: 'unknown', creationError: undefined });
            queueReread(task.workspaceId, 'all');
            scheduleReread(generation);
            return;
          }
          patchTask(task, {
            creation: 'failed',
            creationError:
              error instanceof Error
                ? error.message
                : 'The cloud chat was not created.',
          });
        },
      );
      return run;
    };

    const goOffline = (generation: number, error: unknown): void => {
      if (get().generation !== generation) return;
      get().disconnect('offline');
      if (error instanceof CoreCoworkRequestError)
        set({ offlineReason: error.payload.kind });
      scheduleReconnect(get().generation);
    };

    const scheduleReconnect = (generation: number): void => {
      const reconnect = options.reconnect;
      if (reconnect === undefined) return;
      const delayMs =
        RECONNECT_DELAYS_MS[
          Math.min(reconnects, RECONNECT_DELAYS_MS.length - 1)
        ] ?? 30_000;
      reconnects += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (get().generation !== generation) return;
        const next = reconnect();
        if (next === null) scheduleReconnect(generation);
        else void get().connect(next);
      }, delayMs);
    };

    const queueReread = (
      workspaceId: string,
      changed: ReadonlySet<string> | 'all',
    ): void => {
      const pending = pendingRereads.get(workspaceId) ?? new Set<string>();
      pendingRereads.set(
        workspaceId,
        changed === 'all' || pending === 'all'
          ? 'all'
          : new Set([...pending, ...changed]),
      );
    };

    const flushRereads = (generation: number): void => {
      rereadTimer = null;
      const resync = pendingResync;
      const rereads = [...pendingRereads];
      pendingResync = false;
      pendingRereads.clear();
      const work = serialized(async () => {
        if (resync) await relistAll(generation);
        else
          for (const [workspaceId, changed] of rereads)
            await rereadProject(generation, workspaceId, changed);
      });
      void work.then(
        () => {
          failedRereads = 0;
        },
        (error: unknown) => {
          if (error instanceof StaleGenerationError) return;
          if (
            isRetryableRead(error) &&
            failedRereads < REREAD_RETRIES &&
            get().generation === generation
          ) {
            failedRereads += 1;
            if (resync) pendingResync = true;
            for (const [workspaceId, changed] of rereads)
              queueReread(workspaceId, changed);
            scheduleReread(
              generation,
              Math.max(REREAD_RETRY_MS * failedRereads, retryDelayMs(error)),
            );
            return;
          }
          goOffline(generation, error);
        },
      );
    };

    const scheduleReread = (
      generation: number,
      delayMs = TASK_REREAD_COALESCE_MS,
    ): void => {
      rereadTimer ??= setTimeout(() => flushRereads(generation), delayMs);
    };

    const openTaskStream = async (generation: number): Promise<void> => {
      if (!invoker) throw new StaleGenerationError();
      const opened = await invoker.openStream('core.chat.task.events', {
        scope: 'all',
        cursor: appliedCursor,
      });
      if (get().generation !== generation) {
        void opened.close().catch(() => undefined);
        throw new StaleGenerationError();
      }
      stream = opened;
    };

    const restartFromSnapshot = async (generation: number): Promise<void> => {
      appliedCursor = null;
      await openTaskStream(generation);
      await serialized(() => relistAll(generation));
    };

    const pump = async (
      generation: number,
      skipLeadingResync: boolean,
    ): Promise<void> => {
      let leading = skipLeadingResync;
      let endedWithoutItems = 0;
      for (;;) {
        const current = stream;
        if (!current || get().generation !== generation) return;
        const result = await current.next();
        if (get().generation !== generation) return;
        const frame: Frame = result.done
          ? { kind: 'end', error: null }
          : toFrame(result.value);
        if (frame.kind === 'end') {
          stream = null;
          void current.close().catch(() => undefined);
          if (isCanopySnapshotRequiredError(frame.error)) {
            await restartFromSnapshot(generation);
            leading = true;
            continue;
          }
          if (frame.error !== null)
            throw new CoreCoworkRequestError(frame.error);
          endedWithoutItems += 1;
          if (endedWithoutItems > 1)
            throw new Error('The task stream keeps ending.');
          try {
            await openTaskStream(generation);
            leading = false;
          } catch (error) {
            if (
              !(error instanceof CoreCoworkRequestError) ||
              !isCanopySnapshotRequiredError(error.payload)
            )
              throw error;
            await restartFromSnapshot(generation);
            leading = true;
          }
          continue;
        }
        endedWithoutItems = 0;
        if (!isAfter(frame.cursor, appliedCursor)) continue;
        appliedCursor = frame.cursor;
        const item = CoreChatTaskEventsItemSchema.safeParse(frame.item);
        const wasLeading = leading;
        leading = false;
        if (!item.success) continue;
        if (item.data.kind === 'resync') {
          if (wasLeading) continue;
          pendingResync = true;
        } else {
          const { workspaceId, worktreeId } = item.data;
          const listed = get().projects.find(
            (p) => p.workspaceId === workspaceId,
          );
          if (listed === undefined) pendingResync = true;
          else if (listsTasks(listed.kind))
            queueReread(workspaceId, new Set([worktreeId]));
          else continue;
        }
        scheduleReread(generation);
      }
    };

    return {
      status: 'disabled',
      generation: 0,
      ...EMPTY,

      connect: async (next): Promise<void> => {
        releaseConnection();
        const generation = get().generation + 1;
        const status = get().status === 'online' ? 'offline' : get().status;
        set({ generation, status, ...EMPTY });
        invoker = next;
        try {
          await openTaskStream(generation);
          await relistAll(generation);
          assertCurrent(generation);
          reconnects = 0;
          set({ status: 'online' });
        } catch (error) {
          if (error instanceof StaleGenerationError) return;
          goOffline(generation, error);
          return;
        }
        void pump(generation, true).catch((error: unknown) => {
          if (!(error instanceof StaleGenerationError))
            goOffline(generation, error);
        });
      },

      disconnect: (reason): void => {
        releaseConnection();
        if (reason === 'disabled') reconnects = 0;
        set({ generation: get().generation + 1, status: reason, ...EMPTY });
      },

      createTask: async (workspaceId, title): Promise<CoreCoworkTask> => {
        const generation = get().generation;
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const tabId = globalThis.crypto.randomUUID();
        const task: CoreCoworkTask = {
          key: taskKey(workspaceId, tabId),
          workspaceId,
          worktreeId: tabId,
          title: title ?? '',
          state: 'idle',
          updatedAt: new Date().toISOString(),
        };
        await createChat(generation, task);
        await serialized(() => rereadProject(generation, workspaceId));
        const listed = get().tasksByProject[projectKey(workspaceId)]?.find(
          (each) => each.key === task.key,
        );
        if (listed) return listed;
        const projectTasks =
          get().tasksByProject[projectKey(workspaceId)] ?? [];
        set({
          tasksByProject: {
            ...get().tasksByProject,
            [projectKey(workspaceId)]: [task, ...projectTasks],
          },
        });
        return task;
      },

      beginTask: (workspaceId, title): CoreCoworkTaskStart => {
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const tabId = globalThis.crypto.randomUUID();
        const task: CoreCoworkTask = {
          key: taskKey(workspaceId, tabId),
          workspaceId,
          worktreeId: tabId,
          title: title ?? '',
          state: 'idle',
          updatedAt: new Date().toISOString(),
          creation: 'pending',
        };
        const key = projectKey(workspaceId);
        set({
          tasksByProject: {
            ...get().tasksByProject,
            [key]: [task, ...(get().tasksByProject[key] ?? [])],
          },
        });
        return { task, created: settleCreation(task) };
      },

      retryTask: (workspaceId, worktreeId): Promise<CoreCoworkTask> => {
        const task = get().tasksByProject[projectKey(workspaceId)]?.find(
          (each) => each.key === taskKey(workspaceId, worktreeId),
        );
        if (task?.creation !== 'failed' && task?.creation !== 'unknown')
          return Promise.reject(
            new Error('This task is not waiting on a retry.'),
          );
        return settleCreation(task);
      },

      keepDeletedTask: (workspaceId, worktreeId, title): void => {
        const key = projectKey(workspaceId);
        const tasks = get().tasksByProject[key] ?? [];
        const shown = tasks.find(
          (each) => each.key === taskKey(workspaceId, worktreeId),
        );
        const kept: CoreCoworkTask = {
          ...(shown === undefined
            ? {
                key: taskKey(workspaceId, worktreeId),
                workspaceId,
                worktreeId,
                title,
                updatedAt: new Date().toISOString(),
              }
            : withoutCreation(shown)),
          state: 'idle',
          deleted: true,
        };
        set({
          tasksByProject: {
            ...get().tasksByProject,
            [key]:
              shown === undefined
                ? [kept, ...tasks]
                : tasks.map((each) => (each === shown ? kept : each)),
          },
        });
      },

      forgetTask: (workspaceId, worktreeId): void => {
        const key = projectKey(workspaceId);
        const tasks = get().tasksByProject[key];
        if (
          !tasks?.some((each) => each.key === taskKey(workspaceId, worktreeId))
        )
          return;
        set({
          tasksByProject: {
            ...get().tasksByProject,
            [key]: tasks.filter(
              (each) => each.key !== taskKey(workspaceId, worktreeId),
            ),
          },
        });
      },

      taskCreation: (
        workspaceId,
        worktreeId,
      ): Promise<CoreCoworkTask> | undefined =>
        creations.get(taskKey(workspaceId, worktreeId)),

      archiveTask: (workspaceId, worktreeId): Promise<void> =>
        retireTask(workspaceId, worktreeId, {
          method: 'core.chat.archive',
          action: { type: 'chat.archive_tab', tabId: worktreeId },
          failure: 'The cloud chat was not archived.',
          unknown:
            "Couldn't confirm the task was archived. The list will show where it stands.",
        }),

      deleteTask: (workspaceId, worktreeId): Promise<void> =>
        retireTask(workspaceId, worktreeId, {
          method: 'core.chat.delete',
          action: {
            type: 'chat.close_tab',
            tabId: worktreeId,
            mode: 'discard',
          },
          failure: 'The cloud task was not deleted.',
          unknown:
            "Couldn't confirm the task was deleted. The list will show where it stands.",
        }),

      listArchivedTasks: async (
        workspaceId,
      ): Promise<readonly CoreCoworkArchivedTask[]> => {
        const generation = get().generation;
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const listed = ArchiveContainerListResultSchema.parse(
          await call(generation, 'core.archive.container.list', {
            workspaceId,
          }),
        );
        return listed.containers
          .flatMap((container): CoreCoworkArchivedTask[] => {
            const chatId = container.scope?.chatId;
            if (
              container.kind !== 'work-entry' ||
              container.workspaceId !== workspaceId ||
              chatId === undefined ||
              container.revision === null
            )
              return [];
            return [
              {
                archiveId: container.archiveId,
                revision: container.revision,
                worktreeId: chatId,
                title: container.name,
                archivedAt: container.archivedAt,
                state: container.locked ? 'archived' : 'deleted',
                expiresAt: container.expiresAt,
              },
            ];
          })
          .sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt));
      },

      restoreTask: async (workspaceId, task): Promise<void> => {
        const generation = get().generation;
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const idempotencyKey = globalThis.crypto.randomUUID();
        const result = CoreArchiveContainerRestoreResultSchema.parse(
          await call(generation, 'core.archive.container.restore', {
            archiveId: task.archiveId,
            expectedRevision: task.revision,
            destinationScope: { workspaceId },
            conflictPolicy: 'fail',
            _meta: { idempotencyKey },
          }),
        );
        if (result.operation.status !== 'completed')
          throw new Error('The cloud task was not restored.');
        get().forgetTask(workspaceId, task.worktreeId);
        await serialized(() => rereadProject(generation, workspaceId)).catch(
          () => undefined,
        );
      },

      reorderProjects: async (
        activeWorkspaceId,
        overWorkspaceId,
        visibleWorkspaceIds,
      ): Promise<void> => {
        const generation = get().generation;
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const projects = get().projects;
        const from = projects.findIndex(
          (project) => project.workspaceId === activeWorkspaceId,
        );
        const to = projects.findIndex(
          (project) => project.workspaceId === overWorkspaceId,
        );
        if (from < 0 || to < 0 || from === to) return;
        const moved = [...projects];
        const [active] = moved.splice(from, 1);
        if (active) moved.splice(to, 0, active);
        set({ projects: moved });
        const key = globalThis.crypto.randomUUID();
        try {
          CoreWorkspaceReorderResultSchema.parse(
            await call(generation, 'core.workspace.reorder', {
              visibleWorkspaceIds: [...visibleWorkspaceIds],
              activeWorkspaceId,
              overWorkspaceId,
              _meta: { idempotencyKey: key },
            }),
          );
        } finally {
          await serialized(() => relistAll(generation)).catch(() => undefined);
        }
      },

      updateProject: async (
        workspaceId,
        patch,
        options,
      ): Promise<CoreCoworkProjectSaved> => {
        const generation = get().generation;
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const project = get().projects.find(
          (item) => item.workspaceId === workspaceId,
        );
        if (!project) throw new Error('The cloud project is not listed.');
        const key = globalThis.crypto.randomUUID();
        const expectedRevision = options?.expectedRevision ?? project.revision;
        try {
          const saved = CoreWorkspaceUpdateResultSchema.parse(
            await call(generation, 'core.workspace.update', {
              workspaceId,
              ...(expectedRevision === undefined ? {} : { expectedRevision }),
              patch: {
                ...(patch.name === undefined ? {} : { name: patch.name }),
                ...(patch.color === undefined ? {} : { color: patch.color }),
                ...(patch.hostModeEnabled === undefined
                  ? {}
                  : { hostModeEnabled: patch.hostModeEnabled }),
                ...(patch.hostPorts === undefined
                  ? {}
                  : { hostPorts: [...patch.hostPorts] }),
                ...(patch.egressAllowedHosts === undefined
                  ? {}
                  : { egressAllowedHosts: [...patch.egressAllowedHosts] }),
              },
              _meta: { idempotencyKey: key },
            }),
          );
          return { warnings: saved.warnings ?? [], revision: saved.revision };
        } finally {
          await serialized(() => relistAll(generation)).catch(() => undefined);
        }
      },

      deleteProject: async (workspaceId): Promise<void> => {
        const generation = get().generation;
        if (get().status !== 'online')
          throw new Error('Cloud chats are offline.');
        const project = get().projects.find(
          (item) => item.workspaceId === workspaceId,
        );
        if (project?.revision === undefined)
          throw new Error('The cloud project could not be read. Try again.');
        const key = globalThis.crypto.randomUUID();
        try {
          CoreWorkspaceDeleteResultSchema.parse(
            await call(generation, 'core.workspace.delete', {
              workspaceId,
              expectedRevision: project.revision,
              _meta: { idempotencyKey: key },
            }),
          );
        } finally {
          await serialized(() => relistAll(generation)).catch(() => undefined);
        }
      },
    };
  });
  return store;
}
