import { create } from 'zustand';
import {
  CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION,
  CatalogSnapshotGetResultSchema,
} from '@canopy/protocol/canopy-core';
import type {
  ModelCatalog,
  ModelCatalogOption,
  ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import {
  cloudChatModels,
  cloudChatPickerModels,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { webCoreLocalId } from '@/lib/chat-authority';
import { isServedThinkingLevel } from './translate';
import { webCoreAdvertises } from './web-core-description';

export interface WebCoreModelCatalogState {
  readonly byProject: Readonly<
    Record<string, ReadonlyMap<string, ModelCatalogOption>>
  >;
  readonly failed: Readonly<Record<string, true>>;
  readonly lockedByProject: Readonly<Record<string, WebCoreLockedModels>>;
}

export interface WebCoreLockedModels {
  readonly access: Exclude<ModelLibraryAccess, 'unlocked'>;
  readonly models: ModelCatalog;
}

export const useWebCoreModelCatalogStore = create<WebCoreModelCatalogState>(
  () => ({ byProject: {}, failed: {}, lockedByProject: {} }),
);

const RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000];

const MAX_RETRY_DELAY_MS = 30_000;

interface CatalogReadOptions {
  readonly wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

class CatalogReadError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly delayMs?: number,
  ) {
    super(message);
    this.name = 'CatalogReadError';
  }
}

const reads = new Map<string, Promise<void>>();
const rereads = new Map<string, number>();
let generation = 0;

async function readCatalog(
  connection: CoreCoworkInvoker,
  workspaceId: string,
): Promise<{
  readonly models: Map<string, ModelCatalogOption>;
  readonly locked: WebCoreLockedModels | null;
}> {
  const reply = await connection.request('core.catalog.snapshot.get', {
    scope: { workspaceId },
    kinds: ['model'],
    includeUnavailable: false,
    revision: webCoreAdvertises(
      'core.catalog.snapshot.get',
      CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
    )
      ? CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION
      : CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION,
  });
  if (!reply.ok)
    throw new CatalogReadError(
      reply.error.message,
      reply.error.retry?.kind !== 'never',
      reply.error.retry === undefined || reply.error.retry.kind === 'never'
        ? undefined
        : reply.error.retry.delayMs,
    );
  const parsed = CatalogSnapshotGetResultSchema.safeParse(reply.value);
  if (!parsed.success)
    throw new CatalogReadError(
      'The web core returned an invalid catalog.',
      false,
    );
  return {
    models: new Map(
      cloudChatModels(parsed.data.entries, parsed.data.cloudModels).map(
        (model) => [model.id, model],
      ),
    ),
    locked: cloudChatPickerModels(parsed.data.cloudModels),
  };
}

export function loadWebCoreModelCatalog(
  projectId: string,
  invoker: () => CoreCoworkInvoker | null,
  options: CatalogReadOptions = {},
): Promise<void> {
  const workspaceId = webCoreLocalId(projectId);
  if (workspaceId === null) return Promise.resolve();
  const state = useWebCoreModelCatalogStore.getState();
  if (projectId in state.byProject || projectId in state.failed)
    return Promise.resolve();
  const inFlight = reads.get(projectId);
  if (inFlight !== undefined) return inFlight;
  if (invoker() === null) return Promise.resolve();
  const wait = options.wait ?? sleep;
  const readGeneration = generation;
  const current = (): boolean => readGeneration === generation;
  const read: Promise<void> = (async (): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      const connection = invoker();
      if (connection === null || !current()) return;
      try {
        const read = await readCatalog(connection, workspaceId);
        if (!current()) return;
        publishCatalog(projectId, read);
        return;
      } catch (error) {
        const backoff = RETRY_DELAYS_MS[attempt];
        const retryable =
          !(error instanceof CatalogReadError) || error.retryable;
        if (retryable && backoff !== undefined) {
          const asked =
            error instanceof CatalogReadError ? (error.delayMs ?? 0) : 0;
          await wait(Math.min(Math.max(backoff, asked), MAX_RETRY_DELAY_MS));
          continue;
        }
        reportClientAppError(error);
        if (!current()) return;
        useWebCoreModelCatalogStore.setState((before) => ({
          failed: { ...before.failed, [projectId]: true },
        }));
        return;
      }
    }
  })().finally(() => {
    if (reads.get(projectId) === read) reads.delete(projectId);
  });
  reads.set(projectId, read);
  return read;
}

function publishCatalog(
  projectId: string,
  { models, locked }: Awaited<ReturnType<typeof readCatalog>>,
): void {
  useWebCoreModelCatalogStore.setState((before) => ({
    byProject: { ...before.byProject, [projectId]: models },
    failed: withoutKey(before.failed, projectId),
    lockedByProject:
      locked === null
        ? withoutKey(before.lockedByProject, projectId)
        : { ...before.lockedByProject, [projectId]: locked },
  }));
}

export function reloadWebCoreModelCatalog(
  projectId: string,
  invoker: () => CoreCoworkInvoker | null,
): Promise<void> {
  const firstRead = reads.get(projectId);
  if (firstRead !== undefined)
    return firstRead.then(() => reloadWebCoreModelCatalog(projectId, invoker));
  const workspaceId = webCoreLocalId(projectId);
  const connection = invoker();
  if (
    workspaceId === null ||
    connection === null ||
    !(projectId in useWebCoreModelCatalogStore.getState().byProject)
  )
    return Promise.resolve();
  const readGeneration = generation;
  const reread = (rereads.get(projectId) ?? 0) + 1;
  rereads.set(projectId, reread);
  return readCatalog(connection, workspaceId).then(
    (read) => {
      if (readGeneration === generation && rereads.get(projectId) === reread)
        publishCatalog(projectId, read);
    },
    (error: unknown) => {
      reportClientAppError(error);
    },
  );
}

function reloadWebCoreModelCatalogs(
  projectIds: Iterable<string>,
  invoker: () => CoreCoworkInvoker | null,
): Promise<void> {
  return Promise.all(
    [...new Set(projectIds)].map((projectId) =>
      reloadWebCoreModelCatalog(projectId, invoker),
    ),
  ).then(() => undefined);
}

export function reloadLockedWebCoreModelCatalogs(
  invoker: () => CoreCoworkInvoker | null,
): Promise<void> {
  return reloadWebCoreModelCatalogs(
    [
      ...Object.keys(useWebCoreModelCatalogStore.getState().lockedByProject),
      ...reads.keys(),
    ],
    invoker,
  );
}

export function reloadAllWebCoreModelCatalogs(
  invoker: () => CoreCoworkInvoker | null,
): Promise<void> {
  return reloadWebCoreModelCatalogs(
    [
      ...Object.keys(useWebCoreModelCatalogStore.getState().byProject),
      ...reads.keys(),
    ],
    invoker,
  );
}

export function retryWebCoreModelCatalog(
  projectId: string,
  invoker: () => CoreCoworkInvoker | null,
  options: CatalogReadOptions = {},
): Promise<void> {
  useWebCoreModelCatalogStore.setState((before) => ({
    failed: withoutKey(before.failed, projectId),
  }));
  return loadWebCoreModelCatalog(projectId, invoker, options);
}

function withoutKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  return Object.fromEntries(
    Object.entries(record).filter(([each]) => each !== key),
  );
}

export function webCoreModelOption(
  state: WebCoreModelCatalogState,
  projectId: string,
  model: string | undefined,
): ModelCatalogOption | undefined {
  return model === undefined
    ? undefined
    : state.byProject[projectId]?.get(model);
}

export function webCoreThinkingLevels(
  state: WebCoreModelCatalogState,
  projectId: string,
  model: string | undefined,
): readonly ThinkingLevel[] {
  return (
    webCoreModelOption(
      state,
      projectId,
      model,
    )?.supportedThinkingLevels?.filter(isServedThinkingLevel) ?? []
  );
}

export function webCoreModelLabel(
  state: WebCoreModelCatalogState,
  projectId: string,
  model: string | undefined,
): string | undefined {
  return webCoreModelOption(state, projectId, model)?.label ?? model;
}

const NO_MODELS: ModelCatalog = [];

export function webCorePickerModels(
  models: ModelCatalog,
  model: string | undefined,
): ModelCatalog {
  if (model !== undefined || !models.some((row) => row.isDefault === true))
    return models;
  return models.map((row) => {
    if (row.isDefault !== true) return row;
    const unmarked: ModelCatalogOption = { ...row };
    delete unmarked.isDefault;
    return unmarked;
  });
}

export function webCoreModelList(
  state: WebCoreModelCatalogState,
  projectId: string,
  withLocked: boolean,
): ModelCatalog {
  const models = state.byProject[projectId];
  if (models === undefined) return NO_MODELS;
  const locked = withLocked ? state.lockedByProject[projectId] : undefined;
  return locked?.models ?? [...models.values()];
}

export function webCoreLockedAccess(
  state: WebCoreModelCatalogState,
  projectId: string,
): WebCoreLockedModels['access'] | undefined {
  return state.byProject[projectId] === undefined
    ? undefined
    : state.lockedByProject[projectId]?.access;
}

const SET_MODEL_PROVIDERS: readonly AgentProviderType[] = [
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
];

export function webCoreModelProvider(
  option: ModelCatalogOption,
): AgentProviderType {
  return (
    SET_MODEL_PROVIDERS.find(
      (provider) => provider === option.provider || provider === option.harness,
    ) ?? 'claude'
  );
}

export function clearWebCoreModelCatalog(): void {
  generation += 1;
  reads.clear();
  rereads.clear();
  useWebCoreModelCatalogStore.setState({
    byProject: {},
    failed: {},
    lockedByProject: {},
  });
}
