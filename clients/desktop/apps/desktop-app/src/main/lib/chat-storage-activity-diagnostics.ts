import { performance } from 'node:perf_hooks';
import {
  takeChatStorageActivity,
  CHAT_STORAGE_ACTIVITY_SCOPE_LIMIT,
  type ChatStorageActivity,
  type ChatStorageActivityWindow,
} from '@canopy/desktop-shared/node/chat-storage-activity';
import { getObservabilityService } from '../observability';

export const CHAT_STORAGE_ACTIVITY_INTERVAL_MS = 60_000;
export const PROVISIONAL_CHAT_TRANSCRIPT_WRITE_RATE_BYTES_PER_SECOND =
  1024 * 1024;
const REQUIRED_RATE_SAMPLES = 3;
const MIN_RATE_WINDOW_MS = CHAT_STORAGE_ACTIVITY_INTERVAL_MS * 0.9;
const REQUIRED_RATE_OBSERVED_MS = REQUIRED_RATE_SAMPLES * MIN_RATE_WINDOW_MS;
const MAX_RATE_WINDOW_MS = CHAT_STORAGE_ACTIVITY_INTERVAL_MS * 1.5;

interface WriteRateEpisode {
  sampleCount: number;
  observedMs: number;
  warned: boolean;
}

interface ActivityFields {
  chatStorageWindowMs: number;
  chatStorageCommitCount: number;
  chatStorageMutationCount: number;
  chatStorageBytesWritten: number;
  chatStorageFileSyncCount: number;
  chatStorageDirectorySyncCount: number;
  chatStorageCommitMsTotal: number;
  chatStorageCommitMsMax: number;
  chatStorageQueueWaitMsMax: number;
}

function activityFields(
  activity: ChatStorageActivity,
  windowMs: number,
): ActivityFields {
  return {
    chatStorageWindowMs: windowMs,
    chatStorageCommitCount: activity.commits,
    chatStorageMutationCount: activity.mutations,
    chatStorageBytesWritten: activity.bytesWritten,
    chatStorageFileSyncCount: activity.fileSyncs,
    chatStorageDirectorySyncCount: activity.directorySyncs,
    chatStorageCommitMsTotal: activity.commitMsTotal,
    chatStorageCommitMsMax: activity.commitMsMax,
    chatStorageQueueWaitMsMax: activity.queueWaitMsMax,
  };
}

function attempt(record: () => void): void {
  try {
    record();
  } catch {}
}

export function startChatStorageActivityDiagnostics(): (stopOptions?: {
  flush?: boolean;
}) => void {
  let windowStartedAt = performance.now();
  const episodes = new Map<string, WriteRateEpisode>();
  const emit = (fullWindow: boolean): void => {
    let window: ChatStorageActivityWindow | undefined;
    try {
      window = takeChatStorageActivity();
    } catch {
      window = undefined;
    }
    const endedAt = performance.now();
    const elapsedMs = endedAt - windowStartedAt;
    const windowMs = Math.max(0, Math.round(elapsedMs));
    windowStartedAt = endedAt;
    const rateWindow =
      fullWindow &&
      Number.isFinite(elapsedMs) &&
      elapsedMs >= MIN_RATE_WINDOW_MS &&
      elapsedMs <= MAX_RATE_WINDOW_MS;
    if (!rateWindow || window === undefined) episodes.clear();
    if (window === undefined) return;
    const at = new Date().toISOString();
    if (rateWindow) {
      const admitted = window.scopes.slice(
        0,
        CHAT_STORAGE_ACTIVITY_SCOPE_LIMIT,
      );
      const keys = new Set(admitted.map((scope) => scope.scopeKey));
      for (const key of Array.from(episodes.keys()))
        if (!keys.has(key)) episodes.delete(key);
      for (const scope of admitted) {
        const rate = (scope.activity.transcriptBytesWritten * 1000) / elapsedMs;
        if (
          !(rate > PROVISIONAL_CHAT_TRANSCRIPT_WRITE_RATE_BYTES_PER_SECOND) ||
          !Number.isFinite(rate)
        ) {
          episodes.delete(scope.scopeKey);
          continue;
        }
        const episode = episodes.get(scope.scopeKey) ?? {
          sampleCount: 0,
          observedMs: 0,
          warned: false,
        };
        episode.sampleCount = Math.min(
          REQUIRED_RATE_SAMPLES,
          episode.sampleCount + 1,
        );
        episode.observedMs = Math.min(
          REQUIRED_RATE_OBSERVED_MS + MAX_RATE_WINDOW_MS,
          episode.observedMs + elapsedMs,
        );
        episodes.set(scope.scopeKey, episode);
        if (
          !episode.warned &&
          episode.sampleCount >= REQUIRED_RATE_SAMPLES &&
          episode.observedMs >= REQUIRED_RATE_OBSERVED_MS
        ) {
          episode.warned = true;
          attempt(() =>
            getObservabilityService().recordAppDiagnostic({
              version: 1,
              timestamp: at,
              kind: 'resource_pressure_warning',
              reason: 'chat_transcript_write_rate',
              chatTranscriptWriteScopeDigest: scope.scopeKey,
              chatTranscriptWriteRateBytesPerSecond: rate,
              chatTranscriptWriteRateThresholdBytesPerSecond:
                PROVISIONAL_CHAT_TRANSCRIPT_WRITE_RATE_BYTES_PER_SECOND,
              chatTranscriptWriteRateObservedMs: episode.observedMs,
              chatTranscriptWriteRateSampleCount: episode.sampleCount,
            }),
          );
        }
      }
    }
    for (const scope of window.scopes) {
      const identity = scope.identity;
      if (identity === undefined) continue;
      attempt(() =>
        getObservabilityService().recordSessionDiagnostic({
          version: 1,
          timestamp: at,
          kind: 'chat_storage_diagnostic',
          sessionKey: `${identity.projectId}/${identity.worktreeId}/`,
          projectId: identity.projectId,
          worktreeId: identity.worktreeId,
          chatId: '',
          providerType: 'unknown',
          chatStorageKind: 'activity_summary',
          chatStorageAuthority: 'v2',
          ...activityFields(scope.activity, windowMs),
        }),
      );
    }
    attempt(() =>
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: at,
        kind: 'chat_storage_activity_summary',
        chatStorageScopeCount: window.scopes.length,
        ...activityFields(window.total, windowMs),
      }),
    );
  };

  const timer = setInterval(
    () => emit(true),
    CHAT_STORAGE_ACTIVITY_INTERVAL_MS,
  );
  timer.unref?.();
  let stopped = false;
  return (stopOptions?: { flush?: boolean }): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (stopOptions?.flush === true) emit(false);
    episodes.clear();
  };
}
