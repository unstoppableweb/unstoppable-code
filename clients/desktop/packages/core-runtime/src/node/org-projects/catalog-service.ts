import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
  type CoreOrgProjectCatalogSnapshot,
} from '@canopy/protocol/canopy-core';
import type {
  OrgProjectPreference,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import {
  isOrgProjectCatalogResponse,
  isOrgProjectSummary,
  isRefreshOrgProjectRepositoriesResponse,
} from '@canopy/protocol/org-projects';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestResult,
} from '../cloud-account/request-port';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { canopyCancelledError } from '../../runtime/errors';

type DesktopOrgProjectCatalogSnapshot = CoreOrgProjectCatalogSnapshot;
type OrgProjectCatalogError = NonNullable<
  DesktopOrgProjectCatalogSnapshot['error']
>;

export interface OrgProjectCatalogDeps {
  readonly root: string;
  readonly requests: CloudAccountRequestPort;
  readonly capabilities: () => Promise<readonly string[] | null>;
  readonly available: () => boolean;
  readonly currentContext: () => Promise<WorkspaceContext>;
  readonly subscribeContext: (
    listener: (context: WorkspaceContext) => void,
  ) => () => void;
  readonly rename?: RenameReplacingOptions;
}

class CatalogRequestError extends Error {
  constructor(
    readonly code: 'unsupported-capability' | 'invalid-response' | 'failed',
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const detached = (work: () => Promise<unknown>): void => {
  void work().catch(() => undefined);
};

function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(canopyCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(canopyCancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

type RepositoriesRefreshResult = NonNullable<
  DesktopOrgProjectCatalogSnapshot['repositoriesRefresh']
> | null;

const ORG_PROJECTS_CAPABILITY = 'org-projects-v1';
const ORG_PROJECT_CATALOG_MAX_AGE_MS = 10 * 60 * 1000;
const ORG_PROJECT_CATALOG_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const ORG_PROJECT_REPOSITORY_REFRESH_TIMEOUT_MS = 12_000;

export interface OrgProjectCatalogRefreshOptions {
  force?: boolean;
  repositories?: boolean;
}
const CATALOG_FILE_VERSION = 1;

interface CatalogFile {
  version: typeof CATALOG_FILE_VERSION;
  revision: string;
  projects: OrgProjectSummary[];
  fetchedAt: string;
  etag: string | null;
}

interface CatalogEntry {
  snapshot: DesktopOrgProjectCatalogSnapshot | null;
  etag: string | null;
  inFlight: Promise<DesktopOrgProjectCatalogSnapshot> | null;
}

export interface OrgProjectCatalogService {
  initialize(): Promise<void>;
  setInstallId(installId: string | null): void;
  getInstallId(): string | null;
  list(
    context: WorkspaceContext,
    signal?: AbortSignal,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  peek(context: WorkspaceContext): DesktopOrgProjectCatalogSnapshot | null;
  refresh(
    context: WorkspaceContext,
    options?: OrgProjectCatalogRefreshOptions,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  setPreference(
    context: WorkspaceContext,
    projectId: string,
    preference: OrgProjectPreference,
    signal?: AbortSignal,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  subscribe(
    listener: (snapshot: DesktopOrgProjectCatalogSnapshot | null) => void,
  ): () => void;
  dispose(): void;
}

const SAFE_ORGANIZATION_ID = /^[A-Za-z0-9_-]+$/;

function isSafeContext(context: WorkspaceContext): boolean {
  return (
    context.kind === 'personal' ||
    SAFE_ORGANIZATION_ID.test(context.organizationId)
  );
}

function contextFileName(context: WorkspaceContext): string {
  return context.kind === 'personal'
    ? 'personal'
    : `organization-${context.organizationId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCatalogFile(value: unknown): CatalogFile | null {
  if (
    !isRecord(value) ||
    value.version !== CATALOG_FILE_VERSION ||
    typeof value.revision !== 'string' ||
    typeof value.fetchedAt !== 'string' ||
    !Array.isArray(value.projects)
  ) {
    return null;
  }
  const projects = value.projects.filter(isOrgProjectSummary);
  return {
    version: CATALOG_FILE_VERSION,
    revision: value.revision,
    projects,
    fetchedAt: value.fetchedAt,
    etag: typeof value.etag === 'string' ? value.etag : null,
  };
}

function emptySnapshot(
  context: WorkspaceContext,
  error: OrgProjectCatalogError | null,
): DesktopOrgProjectCatalogSnapshot {
  return {
    context: serializeWorkspaceContext(context),
    revision: '',
    projects: [],
    fetchedAt: new Date(0).toISOString(),
    stale: error !== null,
    error,
  };
}

function markRepositoriesRefresh(
  snapshot: DesktopOrgProjectCatalogSnapshot,
  result: RepositoriesRefreshResult,
): DesktopOrgProjectCatalogSnapshot {
  const unmarked: DesktopOrgProjectCatalogSnapshot = {
    context: snapshot.context,
    revision: snapshot.revision,
    projects: snapshot.projects,
    fetchedAt: snapshot.fetchedAt,
    stale: snapshot.stale,
    error: snapshot.error,
  };
  return result === null
    ? unmarked
    : { ...unmarked, repositoriesRefresh: result };
}

function classifyError(error: unknown): OrgProjectCatalogError {
  if (error instanceof CatalogRequestError) {
    if (error.code === 'unsupported-capability') return 'unavailable';
    if (error.status === 403 || error.status === 404) return 'access-changed';
  }
  return 'offline';
}

function answered(result: CloudAccountRequestResult): {
  body: unknown;
  etag: string | null;
  status: number;
} {
  if (result.kind === 'refused') {
    throw new CatalogRequestError(
      result.reason === 'no_cloud' ? 'unsupported-capability' : 'failed',
      `The catalog request was refused: ${result.reason}`,
    );
  }
  if (result.status !== 304 && (result.status < 200 || result.status > 299)) {
    throw new CatalogRequestError(
      'failed',
      `The catalog request failed with ${String(result.status)}`,
      result.status,
    );
  }
  return {
    body: result.body,
    etag: result.etag ?? null,
    status: result.status,
  };
}

export function createOrgProjectCatalogService(
  deps: OrgProjectCatalogDeps,
): OrgProjectCatalogService {
  const organizationProjectsAvailable = deps.available;
  const entries = new Map<string, CatalogEntry>();
  const requestGenerations = new Map<string, number>();
  const commitQueues = new Map<string, Promise<void>>();
  const listeners = new Set<
    (snapshot: DesktopOrgProjectCatalogSnapshot | null) => void
  >();
  let accountId: string | null = null;
  let accountGeneration = 0;
  let deviceId: string | null = null;
  let unsubscribeAccount: (() => void) | null = null;
  let unsubscribeContext: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let initialized: Promise<void> | null = null;
  let accountAdoptions: Promise<void> = Promise.resolve();

  function syncPolling(): void {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      detached(async () => refresh(await deps.currentContext()));
    }, ORG_PROJECT_CATALOG_REFRESH_INTERVAL_MS);
    timer.unref?.();
  }

  async function readAccountKey(): Promise<string | null> {
    const identity = await deps.requests.current().catch(() => null);
    return accountKey(identity?.kind === 'ready' ? identity.accountId : null);
  }

  function accountKey(rawId: string | null): string | null {
    const id = typeof rawId === 'string' ? rawId.trim() : null;
    if (!id || !/^[a-zA-Z0-9_.-]+$/.test(id) || id === '.' || id === '..')
      return null;
    try {
      accountDir(id);
      return id;
    } catch {
      return null;
    }
  }

  function accountDir(id: string): string {
    const root = deps.root;
    const directory = join(root, id);
    const withinRoot = relative(root, directory);
    if (
      !withinRoot ||
      withinRoot === '..' ||
      withinRoot.startsWith(`..${sep}`) ||
      isAbsolute(withinRoot)
    ) {
      throw new Error('Invalid catalog account directory');
    }
    return directory;
  }

  function filePath(id: string, context: WorkspaceContext): string {
    const directory = accountDir(id);
    const target = join(directory, `${contextFileName(context)}.json`);
    const within = relative(directory, target);
    if (
      !within ||
      isAbsolute(within) ||
      within.startsWith('..') ||
      within.includes(sep)
    )
      throw new Error('Invalid catalog context file');
    return target;
  }

  function broadcast(snapshot: DesktopOrgProjectCatalogSnapshot | null): void {
    listeners.forEach((listener) => {
      listener(snapshot);
    });
  }

  function remember(
    key: string,
    snapshot: DesktopOrgProjectCatalogSnapshot,
    etag: string | null,
  ): void {
    const current = entries.get(key);
    const previous = current?.snapshot ?? null;
    const unchanged =
      previous !== null &&
      JSON.stringify(previous) === JSON.stringify(snapshot);
    entries.set(key, {
      snapshot,
      etag,
      inFlight: current?.inFlight ?? null,
    });
    if (!unchanged) broadcast(snapshot);
  }

  function entryKey(context: WorkspaceContext, id = accountId): string {
    return JSON.stringify([id, serializeWorkspaceContext(context)]);
  }

  function settledSnapshot(
    key: string,
    context: WorkspaceContext,
  ): DesktopOrgProjectCatalogSnapshot {
    return (
      entries.get(key)?.snapshot ??
      emptySnapshot(context, accountId ? null : 'unavailable')
    );
  }

  async function readCached(
    id: string | null,
    context: WorkspaceContext,
  ): Promise<{ file: CatalogFile; etag: string | null } | null> {
    if (!id) return null;
    try {
      const raw = await readFile(filePath(id, context), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const file = normalizeCatalogFile(parsed);
      if (!file) return null;
      return { file, etag: file.etag };
    } catch {
      return null;
    }
  }

  async function persist(
    id: string,
    etag: string | null,
    context: WorkspaceContext,
    snapshot: DesktopOrgProjectCatalogSnapshot,
    isCurrent: () => boolean,
  ): Promise<void> {
    const file: CatalogFile = {
      version: CATALOG_FILE_VERSION,
      revision: snapshot.revision,
      projects: snapshot.projects,
      fetchedAt: snapshot.fetchedAt,
      etag,
    };
    try {
      const target = filePath(id, context);
      await mkdir(accountDir(id), { recursive: true });
      if (!isCurrent()) return;
      const temp = join(accountDir(id), `.catalog.${randomUUID()}.tmp`);
      await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, {
        mode: 0o600,
      });
      if (!isCurrent()) {
        await rm(temp, { force: true });
        return;
      }
      await renameReplacing(
        temp,
        target,
        deps.rename ?? { platform: null },
      ).catch(async (error: unknown) => {
        await rm(temp, { force: true });
        throw error;
      });
    } catch {}
  }

  async function fetchCatalog(
    context: WorkspaceContext,
    etag: string | null,
  ): Promise<
    | {
        kind: 'fresh';
        snapshot: DesktopOrgProjectCatalogSnapshot;
        etag: string | null;
      }
    | { kind: 'not-modified' }
  > {
    const capabilities = await deps.capabilities();
    if (!capabilities?.includes(ORG_PROJECTS_CAPABILITY)) {
      throw new CatalogRequestError(
        'unsupported-capability',
        'Organization projects are not available on this server.',
      );
    }
    const query = new URLSearchParams({
      context: serializeWorkspaceContext(context),
    });
    if (deviceId) query.set('deviceId', deviceId);
    const base = `/api/v1/projects/catalog`;
    const get = async (
      ifNoneMatch: string | null,
    ): Promise<ReturnType<typeof answered>> =>
      answered(
        await deps.requests.request({
          audience: { operation: 'core.orgProject.catalog.list', key: base },
          path: `${base}?${query.toString()}`,
          ...(ifNoneMatch ? { ifNoneMatch } : {}),
          ...(accountId ? { expectedAccountId: accountId } : {}),
        }),
      );
    const first = await get(etag);
    if (first.status === 304) {
      return { kind: 'not-modified' };
    }
    if (!isOrgProjectCatalogResponse(first.body)) {
      throw new CatalogRequestError(
        'invalid-response',
        'The catalog response was not understood.',
      );
    }
    const projects = [...first.body.data];
    let cursor = first.body.nextCursor;
    let pages = 1;
    const cursors = new Set<string>();
    while (cursor !== null) {
      if (cursors.has(cursor)) {
        throw new CatalogRequestError(
          'invalid-response',
          'The catalog pagination did not complete.',
        );
      }
      cursors.add(cursor);
      query.set('cursor', cursor);
      const page = (await get(null)).body;
      if (!isOrgProjectCatalogResponse(page)) {
        throw new CatalogRequestError(
          'invalid-response',
          'The catalog response was not understood.',
        );
      }
      projects.push(...page.data);
      cursor = page.nextCursor;
      pages += 1;
    }
    return {
      kind: 'fresh',
      etag: pages === 1 ? first.etag : null,
      snapshot: {
        context: serializeWorkspaceContext(context),
        revision: first.body.revision,
        projects,
        fetchedAt: new Date().toISOString(),
        stale: false,
        error: null,
      },
    };
  }

  async function refreshRepositories(
    context: WorkspaceContext,
  ): Promise<RepositoriesRefreshResult> {
    if (context.kind !== 'organization') return null;
    try {
      if (!(await deps.capabilities())?.includes(ORG_PROJECTS_CAPABILITY))
        return null;
      const path = '/api/v1/projects/repositories/refresh';
      const answer = answered(
        await deps.requests.request({
          audience: { operation: 'core.orgProject.catalog.refresh', key: path },
          method: 'POST',
          path,
          timeoutMs: ORG_PROJECT_REPOSITORY_REFRESH_TIMEOUT_MS,
          body: { organizationId: context.organizationId },
          ...(accountId ? { expectedAccountId: accountId } : {}),
        }),
      ).body;
      if (!isRefreshOrgProjectRepositoriesResponse(answer)) return 'failed';
      if (answer.status === 'not-connected') return 'not-connected';
      return answer.status === 'failed' || answer.status === 'timed-out'
        ? 'failed'
        : null;
    } catch (error) {
      return error instanceof CatalogRequestError && error.status === 404
        ? null
        : 'failed';
    }
  }

  async function clearUnavailable(
    id: string,
    context: WorkspaceContext,
  ): Promise<DesktopOrgProjectCatalogSnapshot> {
    const key = entryKey(context, id);
    requestGenerations.set(key, (requestGenerations.get(key) ?? 0) + 1);
    const snapshot = emptySnapshot(context, 'unavailable');
    remember(key, snapshot, null);
    const commit = (commitQueues.get(key) ?? Promise.resolve()).then(
      async (): Promise<void> => {
        await rm(filePath(id, context), { force: true });
      },
    );
    const settled = commit.catch((): void => {});
    commitQueues.set(key, settled);
    try {
      await commit;
    } catch {
    } finally {
      if (commitQueues.get(key) === settled) commitQueues.delete(key);
    }
    return snapshot;
  }

  async function refreshNow(
    context: WorkspaceContext,
    options: OrgProjectCatalogRefreshOptions,
  ): Promise<DesktopOrgProjectCatalogSnapshot> {
    if (!organizationProjectsAvailable())
      return emptySnapshot(context, 'unavailable');
    if (!accountId) {
      accountAdoptions = accountAdoptions
        .then(async (): Promise<void> => {
          if (!accountId) await adoptAccount(await readAccountKey());
        })
        .catch((): void => {});
      await accountAdoptions;
      if (accountId) return refresh(context, options);
    }
    const id = accountId;
    const generation = accountGeneration;
    const key = entryKey(context, id);
    const requestGeneration = (requestGenerations.get(key) ?? 0) + 1;
    requestGenerations.set(key, requestGeneration);
    const current = entries.get(key);
    if (!id) {
      const snapshot = emptySnapshot(context, 'unavailable');
      remember(key, snapshot, null);
      return snapshot;
    }
    try {
      const repositoriesRefresh =
        options.repositories === true
          ? await refreshRepositories(context)
          : null;
      const result = await fetchCatalog(
        context,
        options.force || options.repositories ? null : (current?.etag ?? null),
      );
      if (generation !== accountGeneration)
        return emptySnapshot(context, 'unavailable');
      if (requestGeneration !== requestGenerations.get(key))
        return settledSnapshot(key, context);
      if (result.kind === 'not-modified' && !current?.snapshot) {
        return await refreshNow(context, { force: true });
      }
      const snapshot = markRepositoriesRefresh(
        result.kind === 'fresh'
          ? result.snapshot
          : {
              ...(current?.snapshot ?? emptySnapshot(context, null)),
              fetchedAt: new Date().toISOString(),
              stale: false,
              error: null,
            },
        repositoriesRefresh,
      );
      const etag =
        result.kind === 'fresh' ? result.etag : (current?.etag ?? null);
      const isCurrent = (): boolean =>
        generation === accountGeneration &&
        requestGeneration === requestGenerations.get(key);
      const commit = (commitQueues.get(key) ?? Promise.resolve()).then(
        async (): Promise<void> => {
          if (!isCurrent()) return;
          remember(key, snapshot, etag);
          if (!isCurrent()) return;
          await persist(id, etag, context, snapshot, isCurrent);
        },
      );
      const settled = commit.catch((): void => {});
      commitQueues.set(key, settled);
      try {
        await commit;
        if (!isCurrent()) await commitQueues.get(key);
      } finally {
        if (commitQueues.get(key) === settled) commitQueues.delete(key);
      }
      if (generation !== accountGeneration)
        return emptySnapshot(context, 'unavailable');
      if (requestGeneration !== requestGenerations.get(key))
        return settledSnapshot(key, context);
      return snapshot;
    } catch (error) {
      if (generation !== accountGeneration)
        return emptySnapshot(context, 'unavailable');
      if (requestGeneration !== requestGenerations.get(key))
        return settledSnapshot(key, context);
      const reason = classifyError(error);
      if (reason === 'unavailable') return clearUnavailable(id, context);
      const latest = entries.get(key)?.snapshot ? entries.get(key) : current;
      const snapshot: DesktopOrgProjectCatalogSnapshot = latest?.snapshot
        ? markRepositoriesRefresh(
            { ...latest.snapshot, stale: true, error: reason },
            null,
          )
        : emptySnapshot(context, reason);
      remember(key, snapshot, latest?.etag ?? null);
      return snapshot;
    }
  }

  function refresh(
    context: WorkspaceContext,
    options: OrgProjectCatalogRefreshOptions = {},
  ): Promise<DesktopOrgProjectCatalogSnapshot> {
    if (!organizationProjectsAvailable() || !isSafeContext(context))
      return Promise.resolve(emptySnapshot(context, 'unavailable'));
    const key = entryKey(context);
    const current = entries.get(key);
    if (current?.inFlight && !options.force && !options.repositories) {
      return current.inFlight;
    }
    const run = refreshNow(context, options).finally(() => {
      const entry = entries.get(key);
      if (entry && entry.inFlight === run) {
        entry.inFlight = null;
      }
    });
    const latest = entries.get(key);
    entries.set(key, {
      snapshot: latest?.snapshot ?? null,
      etag: latest?.etag ?? null,
      inFlight: run,
    });
    return run;
  }

  async function list(
    context: WorkspaceContext,
    signal?: AbortSignal,
  ): Promise<DesktopOrgProjectCatalogSnapshot> {
    if (!organizationProjectsAvailable() || !isSafeContext(context))
      return emptySnapshot(context, 'unavailable');
    const id = accountId;
    const generation = accountGeneration;
    const key = entryKey(context, id);
    if (id) {
      const capabilities = await deps.capabilities().catch(() => null);
      const unavailable =
        capabilities !== null &&
        !capabilities.includes(ORG_PROJECTS_CAPABILITY);
      if (generation !== accountGeneration)
        return emptySnapshot(context, 'unavailable');
      if (unavailable) return clearUnavailable(id, context);
    }
    let current = entries.get(key);
    if (!current?.snapshot) {
      const cached = await readCached(id, context);
      if (generation !== accountGeneration)
        return emptySnapshot(context, 'unavailable');
      const landed = entries.get(key);
      if (cached && !landed?.snapshot) {
        const snapshot: DesktopOrgProjectCatalogSnapshot = {
          context: serializeWorkspaceContext(context),
          revision: cached.file.revision,
          projects: cached.file.projects,
          fetchedAt: cached.file.fetchedAt,
          stale: false,
          error: null,
        };
        entries.set(key, {
          snapshot,
          etag: landed?.etag ?? cached.etag,
          inFlight: landed?.inFlight ?? null,
        });
        broadcast(snapshot);
      }
      current = entries.get(key);
    }
    if (!current?.snapshot) {
      return untilAborted(refresh(context), signal);
    }
    const age = Date.now() - Date.parse(current.snapshot.fetchedAt);
    if (!Number.isFinite(age) || age > ORG_PROJECT_CATALOG_MAX_AGE_MS) {
      detached(() => refresh(context));
    }
    return current.snapshot;
  }

  async function purgeAccount(id: string | null): Promise<void> {
    entries.clear();
    requestGenerations.clear();
    if (!id) return;
    try {
      await rm(accountDir(id), { recursive: true, force: true });
    } catch {}
  }

  async function adoptAccount(next: string | null): Promise<void> {
    if (next === accountId) return;
    const previous = accountId;
    accountId = next;
    accountGeneration += 1;
    await purgeAccount(previous);
    broadcast(null);
    if (accountId) {
      detached(async () => refresh(await deps.currentContext()));
    }
  }

  return {
    initialize(): Promise<void> {
      initialized ??= (async (): Promise<void> => {
        accountId = await readAccountKey();
        unsubscribeAccount = deps.requests.onAccountChanged((): void => {
          accountAdoptions = accountAdoptions
            .then(async (): Promise<void> =>
              adoptAccount(await readAccountKey()),
            )
            .catch((): void => {});
        });
        unsubscribeContext = deps.subscribeContext((context) => {
          detached(() => refresh(context));
        });
        syncPolling();
      })();
      return initialized;
    },
    setInstallId(installId): void {
      deviceId = installId;
    },
    getInstallId(): string | null {
      return deviceId;
    },
    list,
    peek(context): DesktopOrgProjectCatalogSnapshot | null {
      if (!organizationProjectsAvailable() || !isSafeContext(context))
        return emptySnapshot(context, 'unavailable');
      return entries.get(entryKey(context))?.snapshot ?? null;
    },
    refresh,
    async setPreference(
      context,
      projectId,
      preference,
      signal,
    ): Promise<DesktopOrgProjectCatalogSnapshot> {
      if (!organizationProjectsAvailable() || !isSafeContext(context))
        return emptySnapshot(context, 'unavailable');
      if (signal?.aborted) throw canopyCancelledError();
      const path = `/api/v1/projects/${encodeURIComponent(projectId)}/preference`;
      let sent: CloudAccountRequestResult | undefined;
      try {
        sent = await deps.requests.request({
          audience: {
            operation: 'core.orgProject.catalog.setPreference',
            key: '/api/v1/projects/preference',
          },
          method: 'PUT',
          path,
          body: { preference, ...(deviceId ? { deviceId } : {}) },
          ...(accountId ? { expectedAccountId: accountId } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
      if (signal?.aborted || sent === undefined) {
        detached(() => refresh(context, { force: true }));
        throw canopyCancelledError();
      }
      answered(sent);
      return untilAborted(refresh(context, { force: true }), signal);
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      unsubscribeAccount?.();
      unsubscribeContext?.();
      if (timer) clearInterval(timer);
      listeners.clear();
      entries.clear();
      requestGenerations.clear();
    },
  };
}

export function createCoreOrgProjectCatalogModule(
  deps: OrgProjectCatalogDeps,
  service: OrgProjectCatalogService = createOrgProjectCatalogService(deps),
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.orgProject.catalog',
    plane: 'core',
    services: [
      {
        name: 'core.orgProject.catalog',
        plane: 'core',
        start: (): Promise<void> => service.initialize(),
        stop: { 4: (): void => service.dispose() },
      },
    ],
    definitions: {
      queries: CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS,
      instructions: CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS,
      streams: CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.orgProject.catalog.list': ({ context }, { signal }) =>
          service.list(context, signal),
      },
      instructions: {
        'core.orgProject.catalog.refresh': ({ context, force, repositories }) =>
          service.refresh(context, {
            ...(force === true ? { force } : {}),
            ...(repositories === true ? { repositories } : {}),
          }),
        'core.orgProject.catalog.setPreference': (
          { context, projectId, preference },
          { signal },
        ) => service.setPreference(context, projectId, preference, signal),
      },
      streams: {
        'core.orgProject.catalog.events': ({ installId }, _context, sink) => {
          if (installId !== undefined) service.setInstallId(installId);
          return Promise.resolve(
            service.subscribe((snapshot) => {
              sink.emit({ snapshot });
            }),
          );
        },
      },
    },
  });
}
