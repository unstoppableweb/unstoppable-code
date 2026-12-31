import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  loadPipelineModelAliasPreferences,
  PipelinePreferencesWriteRefusedError,
  savePipelineModelAliasPreferences,
  savePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  peerScopedIdempotencyKey,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  isReservedPipelinePluginCollectionId,
  PIPELINE_PREFERENCE_GRANTS,
  PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
  type PipelineModelAliasesGetResult,
  type PipelineModelAliasesSetParams,
  type PipelinePluginCollectionsSetParams,
  type PipelinePluginCollectionsSetResult,
} from '@canopy/protocol/canopy-core';

const NEVER = { kind: 'never' } as const;

function admit(
  { caller }: CanopyHandlerContext,
  grant: (typeof PIPELINE_PREFERENCE_GRANTS)[keyof typeof PIPELINE_PREFERENCE_GRANTS],
  dataRoot: string,
): void {
  if (!isDesktopPeerCaller(caller) || !caller.grants.includes(grant))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.pipeline.callerRefused',
      message: 'Only the launching desktop reads or saves workflow models.',
      retry: NEVER,
    });
  try {
    const resolve = (path: string): string => realpathSync.native(path);
    if (resolve(getCanopyDataDir()) === resolve(dataRoot)) return;
  } catch {}
  throw new CanopyOperationError({
    kind: 'unavailable',
    message: "Workflow models aren't available on this daemon's data folder.",
    retry: NEVER,
  });
}

function stored(
  saved: Readonly<ReturnType<typeof loadPipelineModelAliasPreferences>>,
): PipelineModelAliasesGetResult['preferences'] {
  const preferences: PipelineModelAliasesGetResult['preferences'] = {};
  for (const [aliasId, entry] of Object.entries(saved))
    if (entry.mode !== 'reset') preferences[aliasId] = entry;
  return preferences;
}

function refused(error: unknown): never {
  if (isStorageOutcomeUnknownError(error))
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        code: CANOPY_OUTCOME_UNKNOWN_CODE,
        message: 'The outcome is unknown.',
        retry: NEVER,
      },
      error,
    );
  if (!(error instanceof PipelinePreferencesWriteRefusedError)) throw error;
  throw new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.pipeline.preferences.writeRefused',
      message: error.message,
      retry: NEVER,
    },
    error,
  );
}

function trimUniqueCollectionKeys(
  map: PipelinePluginCollectionsSetParams['preferences'],
): PipelinePluginCollectionsSetParams['preferences'] {
  const entries = new Map<
    string,
    PipelinePluginCollectionsSetParams['preferences'][string]
  >();
  for (const [rawKey, value] of Object.entries(map)) {
    const key = rawKey.trim();
    const invalid = !key || isReservedPipelinePluginCollectionId(key);
    if (invalid || entries.has(key))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: invalid
          ? 'Reserved or blank plugin collection IDs are not allowed.'
          : 'Duplicate plugin collection IDs are not allowed after trimming whitespace.',
        retry: NEVER,
      });
    entries.set(key, value);
  }
  return Object.fromEntries(entries);
}

async function savePluginCollections(
  locator: NonNullable<PipelinePluginCollectionsSetParams['locator']>,
  params: PipelinePluginCollectionsSetParams,
): Promise<Extract<PipelinePluginCollectionsSetResult, { ok: true }>> {
  try {
    const { preferences, merged } =
      await savePipelinePluginCollectionPreferences(
        locator,
        params.preferences,
        'daemon',
        params.base ? { base: params.base } : {},
      );
    return { ok: true, preferences, merged };
  } catch (error) {
    return refused(error);
  }
}

async function save(
  locator: NonNullable<PipelineModelAliasesSetParams['locator']>,
  params: PipelineModelAliasesSetParams,
): Promise<{
  ok: true;
  preferences: PipelineModelAliasesGetResult['preferences'];
  merged: boolean;
}> {
  try {
    const { preferences, merged } = await savePipelineModelAliasPreferences(
      locator,
      params.preferences,
      'daemon',
      {
        ...(params.aliasIds && { aliasIds: params.aliasIds }),
        ...(params.explicitAliasIds && {
          explicitAliasIds: params.explicitAliasIds,
        }),
        ...(params.base && { base: params.base }),
      },
    );
    return { ok: true, preferences: stored(preferences), merged };
  } catch (error) {
    return refused(error);
  }
}

interface TrackedReplay {
  bytes: number;
  settled: boolean;
  readonly remove: () => void;
}

interface Replay<T> extends TrackedReplay {
  readonly digest: string;
  readonly outcome: Promise<T>;
}

function digestOf(operation: string, params: object): string {
  const json = JSON.stringify([operation, params], (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
  return createHash('sha256').update(json).digest('base64url');
}

export function createDaemonPipelinePreferencesModule(options: {
  readonly dataRoot: string;
  readonly replayLimits?: { readonly entries: number; readonly bytes: number };
}): RuntimeModule {
  const limits = options.replayLimits ?? { entries: 256, bytes: 32 << 20 };
  const aliasReplays = new Map<
    string,
    Replay<Awaited<ReturnType<typeof save>>>
  >();
  const pluginReplays = new Map<
    string,
    Replay<Awaited<ReturnType<typeof savePluginCollections>>>
  >();
  const order = new Set<TrackedReplay>();
  let replayBytes = 0;
  const forget = (entry: TrackedReplay): void => {
    if (!order.delete(entry)) return;
    replayBytes -= entry.bytes;
    entry.remove();
  };
  const evict = (reserve = 0): void => {
    const limit = Math.max(0, limits.entries - reserve);
    for (const entry of order) {
      if (order.size <= limit && replayBytes <= limits.bytes) return;
      if (!entry.settled) continue;
      forget(entry);
    }
  };
  const keyed = <T>(
    bucket: Map<string, Replay<T>>,
    operation: string,
    params: object,
    context: CanopyHandlerContext,
    run: () => Promise<T>,
  ): Promise<T> => {
    const scoped = peerScopedIdempotencyKey(
      context.caller,
      context.metadata.idempotencyKey ?? '',
    );
    const digest = digestOf(operation, params);
    const replay = bucket.get(scoped);
    if (replay && replay.digest !== digest)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'This idempotency key was used for a different save.',
        retry: NEVER,
      });
    if (replay) {
      context.markDispatched?.();
      return replay.outcome;
    }
    evict(1);
    if (order.size >= limits.entries)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many workflow preference saves are already in progress.',
        retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      });
    context.markDispatched?.();
    const outcome = run();
    const entry: Replay<T> = {
      digest,
      outcome,
      bytes: 0,
      settled: false,
      remove: () => {
        if (bucket.get(scoped) === entry) bucket.delete(scoped);
      },
    };
    bucket.set(scoped, entry);
    order.add(entry);
    void outcome.then(
      (result) => {
        entry.settled = true;
        if (!order.has(entry)) return;
        entry.bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
        replayBytes += entry.bytes;
        evict();
      },
      (error: unknown) => {
        entry.settled = true;
        if (!(error instanceof CanopyOperationError)) forget(entry);
        else evict();
      },
    );
    return outcome;
  };
  return defineRuntimeModule({
    name: 'core.pipeline.preferences',
    plane: 'core',
    definitions: {
      queries: PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
      instructions: PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.pipeline.preferences.modelAliases.get': (params, context) => {
          admit(context, PIPELINE_PREFERENCE_GRANTS.read, options.dataRoot);
          return params.locator
            ? {
                preferences: stored(
                  loadPipelineModelAliasPreferences(params.locator),
                ),
              }
            : { preferences: {} };
        },
      },
      instructions: {
        'core.pipeline.preferences.modelAliases.set': (params, context) => {
          admit(context, PIPELINE_PREFERENCE_GRANTS.write, options.dataRoot);
          if (!params.locator)
            return { ok: false, reason: 'missing-locator' } as const;
          const { locator } = params;
          return keyed(
            aliasReplays,
            'core.pipeline.preferences.modelAliases.set',
            params,
            context,
            () => save(locator, params),
          );
        },
        'core.pipeline.preferences.pluginCollections.set': (
          params,
          context,
        ) => {
          admit(context, PIPELINE_PREFERENCE_GRANTS.write, options.dataRoot);
          if (!params.locator)
            return { ok: false, reason: 'missing-locator' } as const;
          const normalized: PipelinePluginCollectionsSetParams = {
            ...params,
            preferences: trimUniqueCollectionKeys(params.preferences),
            ...(params.base && { base: trimUniqueCollectionKeys(params.base) }),
          };
          const { locator } = params;
          return keyed(
            pluginReplays,
            'core.pipeline.preferences.pluginCollections.set',
            normalized,
            context,
            () => savePluginCollections(locator, normalized),
          );
        },
      },
      streams: {},
    },
  });
}
