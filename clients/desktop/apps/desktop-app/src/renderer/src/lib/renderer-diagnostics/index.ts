import { useEffect } from 'react';
import type { RendererDiagnosticsSummary } from '@canopy/execution-engine/types/observability';
import { getChatInterest, subscribeChatInterest } from '@/lib/chat-interest';
import { useChatStore } from '@/stores/chatStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import {
  RENDERER_DIAGNOSTICS_WINDOW_MS,
  createRendererDiagnosticsAggregator,
} from './aggregator';
import { setActiveRendererDiagnostics } from './recorder';

export {
  recordChatEventApplied,
  recordChatStateApplied,
  recordTerminalOutputApplied,
} from './recorder';

const LONG_ANIMATION_FRAME = 'long-animation-frame';

let runningDispose: (() => void) | null = null;

function sendSummary(summary: RendererDiagnosticsSummary): void {
  const observability = window.api?.observability;
  if (typeof observability?.recordRendererSummary !== 'function') return;
  try {
    observability.recordRendererSummary(summary);
  } catch {}
}

export function readFocusedChatRowCount(): number | null {
  const interest = getChatInterest();
  if (interest === null || interest.focused.length === 0) return null;

  const worktreeChats = useChatStore.getState().worktreeChats;
  let largest: number | null = null;
  for (const ref of interest.focused) {
    const scope = worktreeChats[`${ref.projectId}/${ref.worktreeId}`];
    const tab = scope?.tabs.find((candidate) => candidate.id === ref.chatId);
    const committedMessageCount = tab?.transcript?.committedMessageCount;
    if (
      typeof committedMessageCount !== 'number' ||
      !Number.isFinite(committedMessageCount) ||
      committedMessageCount < 0
    ) {
      continue;
    }
    largest =
      largest === null
        ? committedMessageCount
        : Math.max(largest, committedMessageCount);
  }
  return largest;
}

function observeLongAnimationFrames(
  record: (entries: readonly unknown[]) => void,
): () => void {
  if (
    typeof PerformanceObserver === 'undefined' ||
    !Array.isArray(PerformanceObserver.supportedEntryTypes) ||
    !PerformanceObserver.supportedEntryTypes.includes(LONG_ANIMATION_FRAME)
  ) {
    return (): void => {};
  }
  const observer = new PerformanceObserver((list) => {
    record(list.getEntries());
  });
  observer.observe({ type: LONG_ANIMATION_FRAME, buffered: false });
  return (): void => observer.disconnect();
}

export function startRendererDiagnostics(): () => void {
  if (runningDispose !== null) return runningDispose;
  const aggregator = createRendererDiagnosticsAggregator({
    now: () => performance.now(),
    isHidden: () => document.visibilityState === 'hidden',
    remoteWindow: readRemoteControlContext().mode === 'remote',
    focusedChatRowCount: readFocusedChatRowCount,
    send: sendSummary,
  });
  aggregator.setInterest(getChatInterest());
  const unsubscribeInterest = subscribeChatInterest((interest) => {
    aggregator.setInterest(interest);
  });
  const disconnectFrames = observeLongAnimationFrames(
    aggregator.recordFrameEntries,
  );
  const timer = window.setInterval((): void => {
    aggregator.setInterest(getChatInterest());
    aggregator.flush();
  }, RENDERER_DIAGNOSTICS_WINDOW_MS);
  setActiveRendererDiagnostics(aggregator);
  const dispose = (): void => {
    window.clearInterval(timer);
    disconnectFrames();
    unsubscribeInterest();
    setActiveRendererDiagnostics(null);
    if (runningDispose === dispose) runningDispose = null;
  };
  runningDispose = dispose;
  return dispose;
}

export function useRendererDiagnostics(): void {
  useEffect(() => startRendererDiagnostics(), []);
}
