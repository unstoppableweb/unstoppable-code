import { createHeapGuard } from '@canopy/core-runtime/node/heap-guard/heap-guard';
import type {
  HeapGuard,
  HeapPressureLevelListener,
  HeapShedListener,
} from '@canopy/core-runtime/node/heap-guard';
import { dropGitHubPullRequestReadCache } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import { dropGitHubMergeQueueReadCache } from '@canopy/desktop-shared/node/github/merge-queue-read-model';
import { shedCachedTranscripts } from './chat-transcript-log';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';
import {
  bindMemoryHoldToHeapGuard,
  isMemoryHoldActive,
  subscribeMemoryHold,
} from './memory-hold';

let activeGuard: HeapGuard | undefined;
let sharingMemoryHold = false;
const shedListeners = new Set<HeapShedListener>();
const levelListeners = new Set<HeapPressureLevelListener>();

export function onMainHeapShed(listener: HeapShedListener): () => void {
  shedListeners.add(listener);
  return () => {
    shedListeners.delete(listener);
  };
}

export function onMainHeapLevelChange(
  listener: HeapPressureLevelListener,
): () => void {
  levelListeners.add(listener);
  return () => {
    levelListeners.delete(listener);
  };
}

function shedTranscriptCaches(): { bytesEstimated: number; detail: string } {
  const freed = shedCachedTranscripts();
  return {
    bytesEstimated: freed.bytes,
    detail: `active ${freed.activeSidecarBytes} B, recent pages ${freed.recentPageBytes} B, rows ${freed.rowBytes} B`,
  };
}

export function startHeapGuard(): void {
  if (activeGuard) return;
  activeGuard = createHeapGuard({
    host: 'electron-main',
    logger: {
      info(message, details): void {
        logMainProcessInfo(`[heap-guard] ${message}`, details);
      },
      warn(message, details): void {
        logMainProcessWarn(`[heap-guard] ${message}`, details);
      },
    },
    initialHooks: [
      {
        id: 'main:github-pr-read-model',
        priority: 'low',
        order: 30,
        shed: dropGitHubPullRequestReadCache,
      },
      {
        id: 'main:github-merge-queue-read-model',
        priority: 'low',
        order: 40,
        shed: dropGitHubMergeQueueReadCache,
      },
      {
        id: 'main:cached-transcripts',
        priority: 'low',
        order: 50,
        shed: shedTranscriptCaches,
      },
    ],
  });
  activeGuard.onShed((event) => {
    for (const listener of [...shedListeners]) listener(event);
  });
  activeGuard.onLevelChange((level, previous) => {
    for (const listener of [...levelListeners]) listener(level, previous);
  });
  activeGuard.start();
  bindMemoryHoldToHeapGuard(activeGuard);
  subscribeMemoryHold(shareMemoryHoldOnFirstHold);
  shareMemoryHoldOnFirstHold();
}

function shareMemoryHoldOnFirstHold(): void {
  if (sharingMemoryHold || !isMemoryHoldActive()) return;
  sharingMemoryHold = true;
  void import('../canopy-runtime/daemon-chat-ingest-route')
    .then(({ publishMemoryHoldToDaemon }) => publishMemoryHoldToDaemon())
    .catch((error: unknown) => {
      sharingMemoryHold = false;
      logMainProcessWarn('[memory-hold] Could not share the hold', error);
    });
}

export function heapGuardState():
  | { level: string; shedEvents: number }
  | undefined {
  if (!activeGuard) return undefined;
  const snapshot = activeGuard.snapshot();
  return { level: snapshot.currentLevel, shedEvents: snapshot.shedEventCount };
}
