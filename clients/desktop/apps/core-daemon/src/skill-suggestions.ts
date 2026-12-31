import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  resetForPreferenceOff,
  SkillSuggestionsRegistry,
  type SkillSuggestionsFile,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/registry';
import {
  commitScanSuggestions,
  expireForScan,
  missingWorkspaces,
  purgeWorkspaces,
  toScanState,
  type WorkspacesPurge,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/scan-writes';
import { parsePartitionKey } from '@canopy/core-runtime/node/catalog/skill-suggestions/partition-key';
import { SkillSuggestionSurfacingState } from '@canopy/core-runtime/node/catalog/skill-suggestions/surfacing-state';
import {
  CORE_CATALOG_SKILL_SUGGESTION_GRANTS,
  CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING,
  CORE_CATALOG_SKILL_SUGGESTION_OPERATIONS,
  CORE_CATALOG_SKILL_SUGGESTION_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SUGGESTION_STREAM_DEFINITIONS,
  type CatalogSkillSuggestionEvent,
  type SkillSuggestionOrigin,
} from '@canopy/protocol/canopy-core';
import { daemonSkillShareNudges } from './skill-share-nudge';

export interface DaemonSkillSuggestionOptions {
  readonly platform: PlatformOperatingSystem;
  isShareNudgePending: (origin: SkillSuggestionOrigin) => boolean;
  warn?: (message: string) => void;
}

const PURGED_WORKSPACES_MAX = 1024;

function refuseUnlessPeer(context: CanopyHandlerContext): void {
  if (!isDesktopPeerCaller(context.caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop reaches skill suggestions.',
      retry: { kind: 'never' },
    });
}

function failed(error: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.skillSuggestion.failed',
      message: 'Could not save skill suggestion state.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    error,
  );
}

const unconfigured = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.skillSuggestion.unconfigured',
    message: 'Skill suggestions are not configured yet.',
    retry: { kind: 'never' },
  });

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw failed(error);
  }
}

function createDaemonSkillSuggestions(
  dataRoot: string,
  options: DaemonSkillSuggestionOptions,
): { readonly module: RuntimeModule } {
  const daemonId = randomUUID();
  let configured = false;
  let enabled = false;
  let epoch = 0;
  let organizations: ReadonlyMap<string, string> = new Map();
  const registry = new SkillSuggestionsRegistry({
    platform: options.platform,
    path: join(dataRoot, 'skill-suggestions.json'),
    ...(options.warn ? { warn: options.warn } : {}),
  });
  const surfacing = new SkillSuggestionSurfacingState({
    registry,
    isEnabled: (): boolean => enabled,
    now: Date.now,
    isShareNudgePending: options.isShareNudgePending,
    memberOrganizations: (): ReadonlyMap<string, string> => organizations,
    admitsTurn: (turn): boolean =>
      !namesPurged(turn.origin.projectId, turn.partition),
  });
  const requireConfigured = (context: CanopyHandlerContext): void => {
    refuseUnlessPeer(context);
    if (!configured) throw unconfigured();
  };
  const admits = (observed: number): boolean =>
    configured && enabled && observed === epoch;
  const toMap = (
    list: ReadonlyArray<{ id: string; name: string }>,
  ): ReadonlyMap<string, string> =>
    new Map(list.map((entry) => [entry.id, entry.name]));
  async function gatedWrite(
    observed: number,
    mutate: (draft: SkillSuggestionsFile) => boolean,
  ): Promise<{ applied: boolean }> {
    let applied = false;
    await registry.update((draft) => {
      if (!admits(observed)) return false;
      applied = true;
      return mutate(draft);
    });
    return { applied };
  }
  const purgedWorkspaces = new Set<string>();
  const remember = (workspaceId: string): void => {
    purgedWorkspaces.delete(workspaceId);
    purgedWorkspaces.add(workspaceId);
    if (purgedWorkspaces.size > PURGED_WORKSPACES_MAX) {
      const oldest = purgedWorkspaces.values().next().value;
      if (oldest !== undefined) purgedWorkspaces.delete(oldest);
    }
  };
  function namesPurged(projectId: string | null, partition: string): boolean {
    const privateId = parsePartitionKey(partition)?.privateWorkspaceId;
    return (
      (projectId !== null && purgedWorkspaces.has(projectId)) ||
      (privateId !== undefined &&
        privateId !== null &&
        purgedWorkspaces.has(privateId))
    );
  }
  const dropTouched = (ids: readonly string[]): void => {
    if (ids.length === 0) return;
    surfacing.dropPendingForSuggestions(ids);
    surfacing.notifyChanged();
  };
  const event = (
    changed: SkillSuggestionOrigin | null,
  ): CatalogSkillSuggestionEvent => ({
    pendingOrigins: surfacing
      .pendingOrigins()
      .slice(0, CORE_CATALOG_SKILL_SUGGESTION_MAX_PENDING),
    changed,
  });

  const module = defineRuntimeModule({
    name: 'core.catalog.skillSuggestion',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_SKILL_SUGGESTION_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS,
      streams: CORE_CATALOG_SKILL_SUGGESTION_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.catalog.skillSuggestion.getPending': (
          { origin, windowId },
          context,
        ) => {
          requireConfigured(context);
          return { daemonId, pending: surfacing.getPending(origin, windowId) };
        },
        'core.catalog.skillSuggestion.list': async (_params, context) => {
          requireConfigured(context);
          return guarded(async () => ({ suggestions: await surfacing.list() }));
        },
        'core.catalog.skillSuggestion.readScanState': async (
          _params,
          context,
        ) => {
          requireConfigured(context);
          return guarded(async () => ({
            state: toScanState(await registry.read()),
          }));
        },
      },
      instructions: {
        'core.catalog.skillSuggestion.resolve': async (
          { request, windowId, recovery },
          context,
        ) => {
          requireConfigured(context);
          const canRecover =
            request.source === 'banner' &&
            recovery &&
            recovery.daemonId !== daemonId
              ? (partition: string): boolean =>
                  admits(recovery.epoch) &&
                  !namesPurged(request.projectId, partition)
              : undefined;
          return guarded(() =>
            surfacing.resolve(request, windowId, canRecover),
          );
        },
        'core.catalog.skillSuggestion.matchTurn': async (
          { epoch: observed, turn },
          context,
        ) => {
          requireConfigured(context);
          if (!admits(observed)) return {};
          await guarded(() => surfacing.matchTurn(turn));
          return {};
        },
        'core.catalog.skillSuggestion.configure': (params, context) => {
          refuseUnlessPeer(context);
          configured = true;
          organizations = toMap(params.organizations);
          for (const workspaceId of params.purgedWorkspaceIds)
            remember(workspaceId);
          const moved = params.enabled !== enabled || params.epoch !== epoch;
          enabled = params.enabled;
          epoch = params.epoch;
          if (moved || params.reset) surfacing.clearAll();
          return {};
        },
        'core.catalog.skillSuggestion.clear': ({ origin }, context) => {
          refuseUnlessPeer(context);
          surfacing.clear(origin);
          return {};
        },
        'core.catalog.skillSuggestion.expireStale': async (
          { epoch: observed, now, organizations: members },
          context,
        ) => {
          requireConfigured(context);
          let expiredIds: string[] = [];
          const { applied } = await guarded(() =>
            gatedWrite(observed, (draft) => {
              expiredIds = expireForScan(draft, toMap(members), now);
              return expiredIds.length > 0;
            }),
          );
          if (expiredIds.length > 0) surfacing.notifyChanged();
          return { applied, expiredIds };
        },
        'core.catalog.skillSuggestion.markScanned': async (
          { epoch: observed, partition, at },
          context,
        ) => {
          requireConfigured(context);
          return guarded(() =>
            gatedWrite(observed, (draft) => {
              if (namesPurged(null, partition)) return false;
              draft.lastScanAt[partition] = at;
              return true;
            }),
          );
        },
        'core.catalog.skillSuggestion.commitScan': async (
          { epoch: observed, partition, suggestions },
          context,
        ) => {
          requireConfigured(context);
          let confirmed = 0;
          let touchedIds: string[] = [];
          const { applied } = await guarded(() =>
            gatedWrite(observed, (draft) => {
              const stored = commitScanSuggestions(
                draft,
                partition,
                suggestions,
              );
              if (stored.length === 0) return false;
              touchedIds = purgeWorkspaces(
                draft,
                purgedWorkspaces,
                Date.now(),
              ).touchedIds;
              const kept = new Set(
                draft.suggestions
                  .filter((entry) => entry.state === 'confirmed')
                  .map((entry) => entry.id),
              );
              confirmed = stored.filter((id) => kept.has(id)).length;
              return true;
            }),
          );
          if (touchedIds.length > 0) dropTouched(touchedIds);
          else if (confirmed > 0) surfacing.notifyChanged();
          return { applied, confirmed };
        },
        'core.catalog.skillSuggestion.backfillStart': async (
          { epoch: observed, chatIdsSnapshot },
          context,
        ) => {
          requireConfigured(context);
          return guarded(() =>
            gatedWrite(observed, (draft) => {
              draft.backfill = {
                done: false,
                nextChatIndex: 0,
                chatIdsSnapshot: [...chatIdsSnapshot],
              };
              return true;
            }),
          );
        },
        'core.catalog.skillSuggestion.backfillAdvance': async (
          { epoch: observed, nextChatIndex, chatIdsSnapshot },
          context,
        ) => {
          requireConfigured(context);
          return guarded(() =>
            gatedWrite(observed, (draft) => {
              draft.backfill = {
                done: false,
                nextChatIndex,
                chatIdsSnapshot: draft.backfill.chatIdsSnapshot ?? [
                  ...chatIdsSnapshot,
                ],
              };
              return true;
            }),
          );
        },
        'core.catalog.skillSuggestion.backfillComplete': async (
          { epoch: observed },
          context,
        ) => {
          requireConfigured(context);
          return guarded(() =>
            gatedWrite(observed, (draft) => {
              draft.backfill = { done: true, nextChatIndex: 0 };
              return true;
            }),
          );
        },
        'core.catalog.skillSuggestion.resetForPreferenceOff': async (
          _params,
          context,
        ) => {
          requireConfigured(context);
          const changed = await guarded(() =>
            registry.update((draft) => resetForPreferenceOff(draft)),
          );
          surfacing.notifyChanged();
          return { changed: changed !== false };
        },
        'core.catalog.skillSuggestion.purgeMissingWorkspaces': async (
          { liveWorkspaceIds },
          context,
        ) => {
          requireConfigured(context);
          const live = new Set(liveWorkspaceIds);
          let touchedIds: string[] = [];
          let missing: string[] = [];
          await guarded(() =>
            registry.update((draft) => {
              missing = missingWorkspaces(draft, live);
              const result = purgeWorkspaces(draft, missing, Date.now());
              touchedIds = result.touchedIds;
              return result.changed;
            }),
          );
          for (const workspaceId of missing) remember(workspaceId);
          dropTouched(touchedIds);
          return { purgedWorkspaceIds: missing };
        },
        'core.catalog.skillSuggestion.purgeWorkspace': async (
          { workspaceId },
          context,
        ) => {
          requireConfigured(context);
          remember(workspaceId);
          let result: WorkspacesPurge = {
            suggestionsRemoved: 0,
            matchesRemoved: 0,
            touchedIds: [],
            changed: false,
          };
          await guarded(() =>
            registry.update((draft) => {
              result = purgeWorkspaces(draft, [workspaceId], Date.now());
              return result.changed;
            }),
          );
          dropTouched(result.touchedIds);
          return {
            suggestionsRemoved: result.suggestionsRemoved,
            matchesRemoved: result.matchesRemoved,
          };
        },
      },
      streams: {
        'core.catalog.skillSuggestion.events': (_params, context, sink) => {
          refuseUnlessPeer(context);
          sink.emit(event(null));
          const unsubscribe = surfacing.subscribe((changed) => {
            if (sink.emit(event(changed.origin ?? null)) === null)
              unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
  return { module };
}

export const daemonSkillSuggestions = {
  create: createDaemonSkillSuggestions,
  callerGrants: [CORE_CATALOG_SKILL_SUGGESTION_GRANTS.host],
  operations: CORE_CATALOG_SKILL_SUGGESTION_OPERATIONS,
} as const;

export function createDaemonSkillNudgeModules(
  dataRoot: string,
  platform: PlatformOperatingSystem,
): {
  readonly skillShareNudges: RuntimeModule;
  readonly skillSuggestions: RuntimeModule;
  readonly uses: ReturnType<typeof daemonSkillShareNudges.create>['uses'];
} {
  const nudges = daemonSkillShareNudges.create(dataRoot);
  return {
    skillShareNudges: nudges.module,
    skillSuggestions: daemonSkillSuggestions.create(dataRoot, {
      platform,
      isShareNudgePending: nudges.hasPending,
    }).module,
    uses: nudges.uses,
  };
}
