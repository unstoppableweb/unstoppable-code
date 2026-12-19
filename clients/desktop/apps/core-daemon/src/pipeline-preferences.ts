import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  loadPipelineModelAliasPreferences,
  PipelinePreferencesWriteRefusedError,
  savePipelineModelAliasPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  peerScopedIdempotencyKey,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  PIPELINE_PREFERENCE_GRANTS,
  PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
  type PipelineModelAliasesGetResult,
  type PipelineModelAliasesSetParams,
} from '@canopy/protocol/canopy-core';

/*
 * Pipeline model alias choices on core-daemon (CAN-9910 P1a). The daemon
 * writes `pipeline_plugin_preferences` through its one admitted store module,
 * as an opted-in legacy writer beside Electron main and the CLI: the store's
 * cross-process lock serializes all three. Only the launching desktop's
 * proven peer reads or writes; Electron main's model alias IPC sends them
 * on every desktop platform (daemon-pipeline-preferences-route.ts).
 */

const NEVER = { kind: 'never' } as const;

/** The launching desktop's proven peer, holding the grant; or a refusal. */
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
  // The store keys off the process data dir; refuse rather than touch another root.
  try {
    const resolve = (path: string): string => realpathSync.native(path);
    if (resolve(getCanopyDataDir()) === resolve(dataRoot)) return;
  } catch {
    // An unresolvable root is refused below.
  }
  throw new CanopyOperationError({
    kind: 'unavailable',
    message: "Workflow models aren't available on this daemon's data folder.",
    retry: NEVER,
  });
}

/** Stored choices only: the store never keeps a `reset` entry. */
function stored(
  saved: Readonly<ReturnType<typeof loadPipelineModelAliasPreferences>>,
): PipelineModelAliasesGetResult['preferences'] {
  const preferences: PipelineModelAliasesGetResult['preferences'] = {};
  for (const [aliasId, entry] of Object.entries(saved))
    if (entry.mode !== 'reset') preferences[aliasId] = entry;
  return preferences;
}

/** Saves as the daemon writer; a refused write is a typed failure. */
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
}

/** A keyed save remembered for replay: its request digest and outcome. */
interface Replay {
  readonly digest: string;
  readonly outcome: ReturnType<typeof save>;
  bytes: number;
}

/** The request as canonical JSON: object keys sorted, arrays kept in order. */
function digestOf(params: PipelineModelAliasesSetParams): string {
  const json = JSON.stringify(params, (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
  return createHash('sha256').update(json).digest('base64url');
}

export function createDaemonPipelinePreferencesModule(options: {
  /** The daemon's canonical data root; the store must resolve to it. */
  readonly dataRoot: string;
  /** Replay bounds: the oldest saves are forgotten first (tests lower them). */
  readonly replayLimits?: { readonly entries: number; readonly bytes: number };
}): RuntimeModule {
  const limits = options.replayLimits ?? { entries: 256, bytes: 32 << 20 };
  const replays = new Map<string, Replay>();
  let replayBytes = 0;
  const evict = (): void => {
    for (const [key, entry] of replays) {
      if (replays.size <= limits.entries && replayBytes <= limits.bytes) return;
      replays.delete(key);
      replayBytes -= entry.bytes;
    }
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
          // A save fenced by its lease or a dropped connection may still
          // commit, so a same-key retry answers the first outcome instead of
          // saving again. The dispatcher refuses a keyed instruction without
          // a key.
          const scoped = peerScopedIdempotencyKey(
            context.caller,
            context.metadata.idempotencyKey ?? '',
          );
          const digest = digestOf(params);
          const replay = replays.get(scoped);
          if (replay && replay.digest !== digest)
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'This idempotency key was used for a different save.',
              retry: NEVER,
            });
          // A joined save may still be queued: a late abort is outcome unknown.
          context.markDispatched?.();
          if (replay) return replay.outcome;
          const outcome = save(params.locator, params);
          const entry: Replay = { digest, outcome, bytes: 0 };
          replays.set(scoped, entry);
          evict();
          void outcome.then(
            (result) => {
              if (replays.get(scoped) !== entry) return;
              entry.bytes = JSON.stringify(result).length;
              replayBytes += entry.bytes;
              evict();
            },
            (error: unknown) => {
              // Only a refused write is final; a same-key retry saves again.
              if (
                replays.get(scoped) === entry &&
                !(error instanceof CanopyOperationError)
              )
                replays.delete(scoped);
            },
          );
          return outcome;
        },
      },
      streams: {},
    },
  });
}
