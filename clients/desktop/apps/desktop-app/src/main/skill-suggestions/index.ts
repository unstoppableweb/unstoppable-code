import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { SkillSuggestionOrigin } from '@canopy/desktop-shared/lib/skill-suggestions';
import {
  getAllActiveSessionInfos,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import { anyChatWorks } from '../canopy-runtime/chats-working';
import { registerDaemonChatCommitStep } from '../canopy-runtime/daemon-chat-commits';
import { recordSkillSuggestionTelemetry } from '../lib/desktop-telemetry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  hasSuggestionsPreferences,
  isSuggestionAllowed,
  isSkillSuggestionsOptedIn,
  subscribeSuggestionsGate,
  suggestionsGateRevision,
} from '../lib/suggestions-gate';
import type { ScanModelChoice } from './clustering-generator';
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
import { SkillSuggestionScheduler } from './scheduler';
import { TimeSlicer } from '@canopy/core-runtime/node/catalog/skill-suggestions/time-slicer';
import {
  skillSuggestionTurnRecorder,
  type RecordedTurn,
} from './turn-recorder';

const BUSY_RECHECK_MS = 30_000;

const store = getFingerprintStore();
const chainCache = new ChatChainCache(store);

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
  if (
    !isSkillSuggestionsEnabled() ||
    revision !== suggestionsGateRevision('skill-suggestion')
  )
    return;
  const fresh = (await store.append([row])) > 0;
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
    chain: chain?.skills ?? null,
  });
}

const scheduler = new SkillSuggestionScheduler({
  isScanEnabled: isSkillSuggestionScanEnabled,
  chatsWork: anyChatWorks,
  subscribeActivity: (listener) => {
    const stops = [
      subscribeChatSessionActivity(listener),
      registerDaemonChatCommitStep({
        name: 'skill suggestion scans',
        onCommit: () => listener(),
      }),
    ];
    return (): void => {
      for (const stop of stops) stop();
    };
  },
  runPass: async (context): Promise<void> => {
    const { runSkillSuggestionPass } = await import('./pass');
    await runSkillSuggestionPass(context, () => chainCache.reset());
  },
});

function installE2eBackfillProbe(): void {
  if (!__CANOPY_E2E__) return;
  Object.defineProperty(
    globalThis,
    '__CANOPY_E2E_RUN_SKILL_SUGGESTION_BACKFILL__',
    {
      configurable: true,
      value: async (): Promise<Record<string, number | string>> => {
        const [
          { defaultBackfillSources, runBackfill },
          { runScanPass },
          { scanReads },
        ] = await Promise.all([
          import('./backfill'),
          import('./scan'),
          import('./pass'),
        ]);
        const loopDelay = monitorEventLoopDelay({ resolution: 10 });
        loopDelay.enable();
        let chatsWork = await anyChatWorks();
        const recheck = setInterval(() => {
          void anyChatWorks().then((work) => {
            chatsWork ||= work;
          });
        }, BUSY_RECHECK_MS);
        const slicer = new TimeSlicer({
          shouldStop: (): boolean => !isSkillSuggestionsEnabled() || chatsWork,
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
                    ...scanReads,
                    loadGenerator: async () => ({
                      ...(await import('./clustering-generator')),
                      chooseScanModel: (): Promise<ScanModelChoice> =>
                        Promise.resolve({
                          kind: 'skip',
                          reason: 'performance probe',
                        }),
                    }),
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
          clearInterval(recheck);
          loopDelay.disable();
        }
      },
    },
  );
}

async function purgeForPreferenceOff(): Promise<void> {
  const [cleared, reset] = await Promise.allSettled([
    store.clear(),
    skillSuggestionClient.resetForPreferenceOff(),
  ]);
  chainCache.reset();
  if (cleared.status === 'rejected') throw cleared.reason;
  if (reset.status === 'rejected') throw reset.reason;
}

export async function purgeSkillSuggestionsForWorkspace(
  workspaceId: string,
): Promise<void> {
  const [rows, purged] = await Promise.allSettled([
    store.purgeWorkspace(workspaceId),
    skillSuggestionClient.purgeWorkspace(workspaceId),
  ]);
  chainCache.reset();
  if (rows.status === 'rejected') throw rows.reason;
  if (purged.status === 'rejected') throw purged.reason;
}

const originKey = (origin: SkillSuggestionOrigin): string =>
  JSON.stringify([origin.projectId, origin.worktreeId, origin.chatId]);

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
  stopFns.push(skillSuggestionClient.subscribe(clearDisposedSessions));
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
