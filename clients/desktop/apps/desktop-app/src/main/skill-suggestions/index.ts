import { readdir } from 'node:fs/promises';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { SkillSuggestionOrigin } from '@canopy/desktop-shared/lib/skill-suggestions';
import {
  getAllActiveSessionInfos,
  hasActiveChatTurns,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import { recordSkillSuggestionTelemetry } from '../lib/desktop-telemetry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkspacesRootDir } from '../lib/paths';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  hasSuggestionsPreferences,
  isSuggestionAllowed,
  isSkillSuggestionsOptedIn,
  subscribeSuggestionsGate,
  suggestionsGateRevision,
} from '../lib/suggestions-gate';
import {
  defaultBackfillSources,
  listRetainedChatIds,
  runBackfill,
} from './backfill';
import type { InventorySkill, ScanModelChoice } from './clustering-generator';
import {
  isSkillSuggestionScanEnabled,
  isSkillSuggestionsEnabled,
  isSkillSuggestionsPreferenceEnabled,
  onSkillSuggestionsGateChanged,
  setSkillSuggestionsPreference,
  setSkillSuggestionsSourceAllowed,
} from './feature-gate';
import {
  chainMatchId,
  getFingerprintStore,
  turnMatchId,
} from './fingerprint-store';
import { readMemberOrganizations } from './owners';
import { resolveTurnPartition } from './partition';
import {
  buildTurnFingerprint,
  ChatChainCache,
  extendChatChain,
} from './recording';
import type {
  PendingSkillSuggestion,
  ResolveSkillSuggestionRequest,
  SkillSuggestion,
  SkillSuggestionChangedEvent,
} from '@canopy/desktop-shared/lib/skill-suggestions';
import { skillSuggestionClient } from './daemon-client';
import { runScanPass } from './scan';
import { SkillSuggestionScheduler } from './scheduler';
import { TimeSlicer } from '@canopy/core-runtime/node/catalog/skill-suggestions/time-slicer';
import {
  skillSuggestionTurnRecorder,
  type RecordedTurn,
} from './turn-recorder';

/**
 * Wiring for repeat-task skill suggestions (CAN-385): the live recording
 * sink, the idle scheduler, the kill switch and preference purge, session
 * disposal, and workspace deletion. Started next to the local memory
 * consolidation scheduler.
 */
const store = getFingerprintStore();
const chainCache = new ChatChainCache(store);

/** Main's windows reach the daemon-held suggestions through this. */
export const skillSuggestionSurfacing = {
  subscribe: (
    listener: (event: SkillSuggestionChangedEvent) => void,
  ): (() => void) => skillSuggestionClient.subscribe(listener),
  getPending: (
    origin: SkillSuggestionOrigin,
    windowId: number,
  ): Promise<PendingSkillSuggestion | null> =>
    skillSuggestionClient.getPending(origin, windowId),
  list: (): Promise<SkillSuggestion[]> => skillSuggestionClient.list(),
  async resolve(
    request: ResolveSkillSuggestionRequest,
    windowId: number,
  ): Promise<boolean> {
    const { resolved, action } = await skillSuggestionClient.resolve(
      request,
      windowId,
    );
    if (action) recordSkillSuggestionTelemetry(action);
    return resolved;
  },
};

/** Records a completed eligible turn, then checks it against open suggestions. */
export async function handleRecordedTurn(turn: RecordedTurn): Promise<void> {
  const revision = suggestionsGateRevision('skill-suggestion');
  const epoch = skillSuggestionClient.epoch();
  if (!isSkillSuggestionsEnabled()) return;
  const partition = await resolveTurnPartition(turn);
  if (
    !partition ||
    !isSkillSuggestionsEnabled() ||
    revision !== suggestionsGateRevision('skill-suggestion')
  )
    return;
  const row = buildTurnFingerprint(
    {
      projectId: turn.projectId,
      worktreeId: turn.worktreeId,
      chatId: turn.chatId,
      userMessageId: turn.userMessageId,
      auditEntryId: turn.auditEntryId,
      promptText: turn.promptText,
      tools: turn.tools,
      createdAt: turn.completedAt,
      status: turn.status,
    },
    partition,
  );
  if (!row) return;
  const previous = await chainCache.get(turn.chatId);
  const chain = extendChatChain(previous, row);
  // The gate is re-checked before anything is written.
  if (
    !isSkillSuggestionsEnabled() ||
    revision !== suggestionsGateRevision('skill-suggestion')
  )
    return;
  // A turn recorded before (a retry or resume) never extends its chain again.
  const fresh = (await store.append([row])) > 0;
  // Re-checked synchronously, so a preference-off purge queued meanwhile is
  // never followed by this chain row.
  if (
    fresh &&
    chain &&
    isSkillSuggestionsEnabled() &&
    revision === suggestionsGateRevision('skill-suggestion')
  ) {
    await store.append([chain]);
    if (isSkillSuggestionsEnabled()) await chainCache.set(chain);
  }
  if (
    !isSkillSuggestionsEnabled() ||
    revision !== suggestionsGateRevision('skill-suggestion')
  )
    return;
  await skillSuggestionClient.matchTurn(epoch, {
    origin: {
      projectId: turn.projectId,
      worktreeId: turn.worktreeId,
      chatId: turn.chatId,
    },
    partition: partition.key,
    turnId: turnMatchId(row),
    chainId: chainMatchId(row),
    shape: row,
    // A turn that invoked no skill cannot complete a chain.
    chain: chain?.skills ?? null,
  });
}

async function loadInventorySkills(): Promise<InventorySkill[]> {
  try {
    const { loadCachedInventory } =
      await import('../plugins/invocable-inventory-service');
    const cache = await loadCachedInventory();
    const seen = new Set<string>();
    const skills: InventorySkill[] = [];
    for (const entry of cache?.entries ?? []) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      skills.push({ name: entry.name, description: entry.description });
    }
    return skills;
  } catch (error) {
    logMainProcessWarn('[skill-suggestions] inventory read failed', error);
    return [];
  }
}

/** Workspace ids that still exist; rows for others are pruned at scan time. */
async function liveWorkspaceIds(): Promise<ReadonlySet<string> | null> {
  try {
    const entries = await readdir(getWorkspacesRootDir(), {
      withFileTypes: true,
    });
    return new Set(
      entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    );
  } catch {
    return null;
  }
}

/** Chats that still exist; `null` keeps every row when a read fails. */
async function retainedChatIds(
  now: number,
): Promise<ReadonlySet<string> | null> {
  try {
    return await listRetainedChatIds(now);
  } catch (error) {
    logMainProcessWarn('[skill-suggestions] chat listing failed', error);
    return null;
  }
}

const scheduler = new SkillSuggestionScheduler({
  isScanEnabled: isSkillSuggestionScanEnabled,
  hasBusySession: hasActiveChatTurns,
  subscribeActivity: subscribeChatSessionActivity,
  runPass: async ({ slicer }): Promise<void> => {
    // CAN-9909 Z-STRT: backfill and scans read chats through main's chat
    // state, which it never builds once the daemon hosts chats.
    if (!isChatStateConstructionAdmitted()) return;
    // A deletion whose purge never reached the daemon is caught up too.
    await skillSuggestionClient.purgeMissingWorkspaces();
    const before = await skillSuggestionClient.readScanState();
    const waiveMinimum = !before.backfill.done;
    if (!before.backfill.done) {
      const result = await runBackfill({
        store,
        state: skillSuggestionClient,
        slicer,
        now: Date.now,
        isAllowed: isSkillSuggestionScanEnabled,
        ...defaultBackfillSources,
      });
      chainCache.reset();
      if (result === 'cancelled') return;
    }
    await runScanPass(
      {
        store,
        state: skillSuggestionClient,
        slicer,
        now: Date.now,
        isAllowed: isSkillSuggestionScanEnabled,
        readPreferences: readPreferencesFile,
        readOrganizations: readMemberOrganizations,
        loadInventory: loadInventorySkills,
        loadGenerator: () => import('./clustering-generator'),
        liveProjectIds: liveWorkspaceIds,
        liveChatIds: retainedChatIds,
        onPartitionScanned: (outcome, candidateCount) =>
          recordSkillSuggestionTelemetry({
            action: 'scan',
            outcome,
            candidateCount,
          }),
      },
      { waiveMinimum },
    );
  },
});

/**
 * Performance seam for the `skill-suggestions-backfill` scenario. Scans never
 * run in E2E builds, so this runs the first-scan backfill and clustering on
 * demand, under the same gate and time slicer as the scheduler, with the model
 * step stubbed out, and reports main event-loop delay. The build-time gate
 * removes it from production.
 */
function installE2eBackfillProbe(): void {
  if (!__CANOPY_E2E__) return;
  Object.defineProperty(
    globalThis,
    '__CANOPY_E2E_RUN_SKILL_SUGGESTION_BACKFILL__',
    {
      configurable: true,
      value: async (): Promise<Record<string, number | string>> => {
        const loopDelay = monitorEventLoopDelay({ resolution: 10 });
        loopDelay.enable();
        const slicer = new TimeSlicer({
          shouldStop: (): boolean =>
            !isSkillSuggestionsEnabled() || hasActiveChatTurns(),
        });
        const startedAt = performance.now();
        try {
          const backfill = await runBackfill({
            store,
            state: skillSuggestionClient,
            slicer,
            now: Date.now,
            isAllowed: isSkillSuggestionsEnabled,
            ...defaultBackfillSources,
          });
          chainCache.reset();
          const backfillMs = performance.now() - startedAt;
          let scannedPartitions = 0;
          let candidateCount = 0;
          const scan =
            backfill === 'done'
              ? await runScanPass(
                  {
                    store,
                    state: skillSuggestionClient,
                    slicer,
                    now: Date.now,
                    isAllowed: isSkillSuggestionsEnabled,
                    readPreferences: readPreferencesFile,
                    readOrganizations: readMemberOrganizations,
                    loadInventory: loadInventorySkills,
                    loadGenerator: async () => ({
                      ...(await import('./clustering-generator')),
                      chooseScanModel: (): Promise<ScanModelChoice> =>
                        Promise.resolve({
                          kind: 'skip',
                          reason: 'performance probe',
                        }),
                    }),
                    liveProjectIds: liveWorkspaceIds,
                    liveChatIds: retainedChatIds,
                    onPartitionScanned: (_outcome, count) => {
                      scannedPartitions += 1;
                      candidateCount += count;
                    },
                  },
                  { waiveMinimum: true },
                )
              : 'cancelled';
          const rows = await store.read();
          return {
            backfill,
            scan,
            durationMs: performance.now() - startedAt,
            backfillMs,
            turnRows: rows.filter((row) => row.kind === 'turn').length,
            chainRows: rows.filter((row) => row.kind === 'chat_chain').length,
            scannedPartitions,
            candidateCount,
            longestSliceMs: slicer.longestSliceMs,
            sliceYields: slicer.yields,
            eventLoopDelayP99Ms: loopDelay.percentile(99) / 1e6,
            eventLoopDelayMaxMs: loopDelay.max / 1e6,
          };
        } finally {
          loopDelay.disable();
        }
      },
    },
  );
}

async function purgeForPreferenceOff(): Promise<void> {
  // A failed fingerprint delete never keeps open suggestions on disk.
  // The daemon resets its state and tells open lists.
  const [cleared, reset] = await Promise.allSettled([
    store.clear(),
    skillSuggestionClient.resetForPreferenceOff(),
  ]);
  chainCache.reset();
  if (cleared.status === 'rejected') throw cleared.reason;
  if (reset.status === 'rejected') throw reset.reason;
}

export interface SkillSuggestionWorkspacePurge {
  fingerprintRowsRemoved: number;
  suggestionsRemoved: number;
  matchesRemoved: number;
}

/** Workspace deletion: drop its rows, private suggestions and matches. */
export async function purgeSkillSuggestionsForWorkspace(
  workspaceId: string,
): Promise<SkillSuggestionWorkspacePurge> {
  // A failed fingerprint purge never keeps the workspace's suggestions; the
  // daemon drops their banners and tells open lists.
  const [rows, purged] = await Promise.allSettled([
    store.purgeWorkspace(workspaceId),
    skillSuggestionClient.purgeWorkspace(workspaceId),
  ]);
  chainCache.reset();
  if (rows.status === 'rejected') throw rows.reason;
  if (purged.status === 'rejected') throw purged.reason;
  return {
    fingerprintRowsRemoved: rows.value,
    suggestionsRemoved: purged.value.suggestionsRemoved,
    matchesRemoved: purged.value.matchesRemoved,
  };
}

const originKey = (origin: SkillSuggestionOrigin): string =>
  JSON.stringify([origin.projectId, origin.worktreeId, origin.chatId]);

/** A disposed chat session drops its pending banner, as the share nudge does. */
function clearDisposedSessions(): void {
  const pending = skillSuggestionClient.pendingOrigins();
  if (pending.length === 0) return;
  const live = new Set(
    getAllActiveSessionInfos().map((info) => originKey(info)),
  );
  for (const origin of pending) {
    if (!live.has(originKey(origin))) skillSuggestionClient.clear(origin);
  }
}

const stopFns: Array<() => void> = [];

/** Applies the persisted preference; called at startup and on every save. */
export function applySkillSuggestionsPreference(enabled: boolean): void {
  setSkillSuggestionsPreference(enabled);
}

export function startSkillSuggestions(): void {
  if (stopFns.length > 0) return;
  skillSuggestionTurnRecorder.setSink(handleRecordedTurn);
  stopFns.push(
    onSkillSuggestionsGateChanged((change) => {
      if (!change.enabled) {
        skillSuggestionTurnRecorder.dropOpenTurns();
        // The daemon client moved the gate epoch: pending banners drop.
        scheduler.cancelInFlight();
      }
      if (
        change.cause === 'preference' &&
        !isSkillSuggestionsPreferenceEnabled()
      ) {
        void purgeForPreferenceOff().catch((error: unknown) =>
          logMainProcessWarn(
            '[skill-suggestions] preference purge failed',
            error,
          ),
        );
      }
      if (change.enabled) scheduler.handleActivity();
    }),
  );
  stopFns.push(subscribeChatSessionActivity(clearDisposedSessions));
  // A banner the daemon surfaced (or kept across a reconnect) after its
  // chat's session ended reaches main as an event: it is cleared then.
  stopFns.push(skillSuggestionClient.subscribe(clearDisposedSessions));
  // Deletions whose purge never reached the daemon (an outage, then a
  // quit) are caught up at start, whatever the gate, before any other call.
  void skillSuggestionClient
    .purgeMissingWorkspaces()
    .catch((error: unknown) =>
      logMainProcessWarn(
        '[skill-suggestions] workspace catch-up failed',
        error,
      ),
    );
  scheduler.start();
  stopFns.push(() => scheduler.stop());
  installE2eBackfillProbe();
  const applyGate = (): void => {
    // Unknown closes eligibility but cannot authorize deleting persisted data.
    if (!hasSuggestionsPreferences()) return;
    setSkillSuggestionsSourceAllowed(isSuggestionAllowed('skill-suggestion'));
    applySkillSuggestionsPreference(isSkillSuggestionsOptedIn());
  };
  stopFns.push(subscribeSuggestionsGate(applyGate));
  applyGate();
}

export function stopSkillSuggestions(): void {
  skillSuggestionTurnRecorder.setSink(null);
  skillSuggestionTurnRecorder.dropOpenTurns();
  for (const stop of stopFns.splice(0)) stop();
}
