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

// Repeat-task skill suggestions (CAN-9911): the single writer of
// skill-suggestions.json and the holder of the per-chat pending banners,
// reached only by Electron main's proven peer. Main's scanner, backfill,
// purges and live turn matching are typed instructions; none of them reads,
// modifies and writes the file itself.

export interface DaemonSkillSuggestionOptions {
  readonly platform: PlatformOperatingSystem;
  /** The share nudge's pending check; both now live in this daemon. */
  isShareNudgePending: (origin: SkillSuggestionOrigin) => boolean;
  warn?: (message: string) => void;
}

/** Deleted workspaces remembered so a late scan commit cannot revive them. */
const PURGED_WORKSPACES_MAX = 1024;

function refuseUnlessPeer(context: CanopyHandlerContext): void {
  if (!isDesktopPeerCaller(context.caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop reaches skill suggestions.',
      retry: { kind: 'never' },
    });
}

// No suggestion text, partitions or prompt content in errors.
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
  // Main's gate: nothing is surfaced, matched or scanned until it arrives.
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
    // A turn captured before its workspace's deletion never counts after it.
    admitsTurn: (turn): boolean =>
      !namesPurged(turn.origin.projectId, turn.partition),
  });
  const requireConfigured = (context: CanopyHandlerContext): void => {
    refuseUnlessPeer(context);
    if (!configured) throw unconfigured();
  };
  /**
   * A gated write lands only under the gate main observed: open, and the
   * same epoch. Re-checked inside the serialized write, so a gate change
   * that arrives while the write is queued discards it.
   */
  const admits = (observed: number): boolean =>
    configured && enabled && observed === epoch;
  const toMap = (
    list: ReadonlyArray<{ id: string; name: string }>,
  ): ReadonlyMap<string, string> =>
    new Map(list.map((entry) => [entry.id, entry.name]));
  /** A gated write; `applied` is false when the gate refused it. */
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
  // Workspaces deleted since this daemon started: a scan that read its
  // rows before the deletion never brings their data back (CAN-9911).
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
  /** Purged or cut suggestions lose every banner and snapshot. */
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
          // Not gated: pending resolutions still drain while it is closed.
          // A restart drops the in-memory ticket. Only honor a delivery
          // from a different instance, under the original gate epoch.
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
          // A gate change (or a new main) drops every pending banner.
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
              // A deleted workspace's private partition gets no scan time.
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
              // The scan may have read rows of a workspace deleted since.
              touchedIds = purgeWorkspaces(
                draft,
                purgedWorkspaces,
                Date.now(),
              ).touchedIds;
              // Only suggestions still open count: a purge may expire one.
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
          // A preference-off reset during main's append is never undone:
          // it moved the epoch, so this advance is refused.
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
          // Not gated: the preference is off when this runs.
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
          // Not gated: deletions whose purge never reached this daemon (an
          // outage, then a quit) are caught up whatever the gate.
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
          // Not gated: a deleted workspace's data goes whatever the gate.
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

/** The module, the peer-only grant and the lease-bound operations. */
export const daemonSkillSuggestions = {
  create: createDaemonSkillSuggestions,
  callerGrants: [CORE_CATALOG_SKILL_SUGGESTION_GRANTS.host],
  operations: CORE_CATALOG_SKILL_SUGGESTION_OPERATIONS,
} as const;

/**
 * Share nudges and skill suggestions together: a banner is never surfaced
 * over a chat's pending share nudge, checked in this daemon.
 */
export function createDaemonSkillNudgeModules(
  dataRoot: string,
  platform: PlatformOperatingSystem,
): {
  readonly skillShareNudges: RuntimeModule;
  readonly skillSuggestions: RuntimeModule;
} {
  const nudges = daemonSkillShareNudges.create(dataRoot);
  return {
    skillShareNudges: nudges.module,
    skillSuggestions: daemonSkillSuggestions.create(dataRoot, {
      platform,
      isShareNudgePending: nudges.hasPending,
    }).module,
  };
}
