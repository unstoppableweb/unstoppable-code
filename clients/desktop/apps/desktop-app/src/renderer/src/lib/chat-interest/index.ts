import { useEffect } from 'react';
import type {
  ChatInterestChatRef,
  ChatInterestDeclaration,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { declarePairedComputerChatInterest } from '@/stores/chat/paired-computer';
import { followWebCoreLiveChats } from '@/stores/chat/web-core';
import { useChatStore } from '@/stores/chatStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { usePipelineAssistantScopeStore } from '@/components/pipeline/pipelineAssistantScope';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useObservabilityStore } from '@/stores/observabilityStore';
import {
  PIPELINE_ASSISTANT_UI_STATE_KEY,
  pipelineAssistantScopeKey,
  computeFocusedChats,
  readChatInterestSources,
  type ChatInterestSurface,
} from './focused-chats';
import { setChatInterestRedeclareHandler } from './redeclare';
import { observabilityEntriesInterestRegistry } from './observability-interest';
import { expandedRunRegistry } from './run-interest';
import {
  createChatInterestTracker,
  type ChatInterest,
  type ChatInterestListener,
  type ChatInterestTracker,
} from './tracker';

export {
  MAX_FOCUSED_CHATS,
  MAX_FOCUSED_RUNS,
  MAX_WARM_CHATS,
  WARM_CHAT_LIMIT,
  type ChatInterest,
  type ChatInterestListener,
} from './tracker';
export { registerExpandedRun, useExpandedRunInterest } from './run-interest';
export {
  observabilityEntriesInterestRegistry,
  useObservabilityEntriesInterest,
} from './observability-interest';
export type { ChatInterestSurface } from './focused-chats';
export { requestChatInterestRedeclare } from './redeclare';

const HIDDEN_WINDOW_FRAME_FALLBACK_MS = 100;

let observabilityEntriesSupported = true;
let observabilityInterestGeneration = 0;
let observabilityCatchUpGeneration = 0;
let observabilityCatchUpTask: Promise<void> | null = null;

let running: {
  readonly surface: ChatInterestSurface;
  readonly tracker: ChatInterestTracker;
  readonly dispose: () => void;
} | null = null;
const listeners = new Set<ChatInterestListener>();

function scheduleFrame(callback: () => void): () => void {
  let done = false;
  const run = (): void => {
    if (done) return;
    done = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    callback();
  };
  const frame = requestAnimationFrame(run);
  const timer = setTimeout(run, HIDDEN_WINDOW_FRAME_FALLBACK_MS);
  return (): void => {
    done = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}

function withoutObservabilityEntries(
  declaration: ChatInterestDeclaration,
): ChatInterestDeclaration {
  const legacy = { ...declaration };
  delete legacy.observabilityEntries;
  return legacy;
}

function splitChatInterest(declaration: ChatInterestDeclaration): {
  readonly local: ChatInterestDeclaration;
  readonly paired: ChatInterestDeclaration;
} {
  const isWebCore = (ref: ChatInterestChatRef): boolean =>
    isWebCoreScope(ref.projectId);
  const isPaired = (ref: ChatInterestChatRef): boolean =>
    isPairedComputerId(ref.projectId);
  const isLocal = (ref: ChatInterestChatRef): boolean =>
    !isWebCore(ref) && !isPaired(ref);
  followWebCoreLiveChats(declaration.focused.filter(isWebCore));
  return {
    local: {
      ...declaration,
      focused: declaration.focused.filter(isLocal),
      warm: declaration.warm.filter(isLocal),
      ...(declaration.focusedRuns === undefined
        ? {}
        : { focusedRuns: declaration.focusedRuns.filter(isLocal) }),
    },
    paired: {
      focused: declaration.focused.filter(isPaired),
      warm: declaration.warm.filter(isPaired),
    },
  };
}

async function sendChatInterest(
  interest: ChatInterestDeclaration,
): Promise<void> {
  const { local, paired } = splitChatInterest(interest);
  void declarePairedComputerChatInterest(paired).catch(
    (error: unknown): void => {
      reportClientAppError(error);
    },
  );
  const chatApi = window.api?.chat;
  if (typeof chatApi?.setInterest !== 'function') {
    return;
  }
  if (!observabilityEntriesSupported) {
    await chatApi.setInterest(withoutObservabilityEntries(local));
    return;
  }
  try {
    await chatApi.setInterest(local);
  } catch (error) {
    if (local.observabilityEntries === undefined) throw error;
    await chatApi.setInterest(withoutObservabilityEntries(local));
    observabilityEntriesSupported = false;
  }
}

function requestObservabilitySnapshotCatchUp(): void {
  observabilityInterestGeneration += 1;
  if (!observabilityEntriesInterestRegistry.active()) return;
  if (observabilityCatchUpTask !== null) return;

  const catchUp = async (): Promise<void> => {
    while (observabilityEntriesInterestRegistry.active()) {
      const generation = observabilityInterestGeneration;
      try {
        await flushChatInterest();
      } catch {
        if (
          observabilityEntriesInterestRegistry.active() &&
          generation !== observabilityInterestGeneration
        ) {
          continue;
        }
        observabilityCatchUpGeneration = generation;
        return;
      }

      if (!observabilityEntriesInterestRegistry.active()) return;
      if (generation !== observabilityInterestGeneration) continue;

      try {
        const snapshot = await window.api.observability.loadSnapshot();
        if (
          observabilityEntriesInterestRegistry.active() &&
          generation === observabilityInterestGeneration
        ) {
          useObservabilityStore.getState().applySnapshot(snapshot);
          observabilityCatchUpGeneration = generation;
          return;
        }
      } catch {
        if (
          !observabilityEntriesInterestRegistry.active() ||
          generation === observabilityInterestGeneration
        ) {
          observabilityCatchUpGeneration = generation;
          return;
        }
      }
    }
  };

  const task = catchUp();
  observabilityCatchUpTask = task.finally(() => {
    observabilityCatchUpTask = null;
    if (
      observabilityEntriesInterestRegistry.active() &&
      observabilityInterestGeneration !== observabilityCatchUpGeneration
    ) {
      requestObservabilitySnapshotCatchUp();
    }
  });
}

function logSendFailure(error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn('Failed to declare chat interest', error);
}

function activeTabScopeKeys(surface: ChatInterestSurface): string[] {
  if (surface === 'main') {
    const key = pipelineAssistantScopeKey();
    return key === null ? [] : [key];
  }
  const { activeChatProjectId, activeWorkEntryId } =
    useStandaloneChatStore.getState();
  return activeWorkEntryId === null
    ? []
    : [`${activeChatProjectId}/${activeWorkEntryId}`];
}

function subscribeSources(
  surface: ChatInterestSurface,
  invalidate: () => void,
): () => void {
  const unsubscribers = [
    usePipelineAssistantScopeStore.subscribe((state, previous) => {
      if (state.scopeId !== previous.scopeId) invalidate();
    }),
    useNavigationStore.subscribe((state, previous) => {
      if (
        state.activePage !== previous.activePage ||
        state.settingsOpen !== previous.settingsOpen
      ) {
        invalidate();
      }
    }),
    useChatStore.subscribe((state, previous) => {
      if (
        state.selectedWorktree !== previous.selectedWorktree ||
        state.pairedChatSelection !== previous.pairedChatSelection
      ) {
        invalidate();
        return;
      }
      if (state.worktreeChats === previous.worktreeChats) return;
      const changed = activeTabScopeKeys(surface).some(
        (key) =>
          state.worktreeChats[key]?.activeTabId !==
          previous.worktreeChats[key]?.activeTabId,
      );
      if (changed) invalidate();
    }),
    useStandaloneChatStore.subscribe((state, previous) => {
      if (
        state.activeChatProjectId !== previous.activeChatProjectId ||
        state.activeWorkEntryId !== previous.activeWorkEntryId
      ) {
        invalidate();
      }
    }),
    usePanelLayoutStore.subscribe((state, previous) => {
      if (state.layouts !== previous.layouts) invalidate();
    }),
    usePanelWindowsStore.subscribe((state, previous) => {
      if (state.auxWindows !== previous.auxWindows) invalidate();
    }),
  ];
  if (surface === 'main') {
    unsubscribers.push(
      useCurrentUiStateStore.subscribe((state, previous) => {
        if (
          state.slices[PIPELINE_ASSISTANT_UI_STATE_KEY] !==
          previous.slices[PIPELINE_ASSISTANT_UI_STATE_KEY]
        ) {
          invalidate();
        }
      }),
    );
  } else {
    unsubscribers.push(
      useAppAdvisorStore.subscribe((state, previous) => {
        if (state.layout !== previous.layout) invalidate();
      }),
    );
  }
  return (): void => {
    unsubscribers.forEach((unsubscribe) => unsubscribe());
  };
}

export function startChatInterestTracking(
  surface: ChatInterestSurface,
): () => void {
  if (running !== null) {
    if (running.surface === surface) return running.dispose;
    running.dispose();
  }
  const tracker = createChatInterestTracker({
    readFocused: () => computeFocusedChats(readChatInterestSources(surface)),
    readExpandedRuns: () => expandedRunRegistry.list(),
    readObservabilityEntries: () =>
      observabilityEntriesInterestRegistry.active(),
    send: sendChatInterest,
    scheduleFrame,
    onSendFailed: logSendFailure,
  });
  const unsubscribeTracker = tracker.subscribe((interest) => {
    listeners.forEach((listener) => listener(interest));
  });
  const unsubscribeExpandedRuns = expandedRunRegistry.subscribe(
    tracker.invalidate,
  );
  const unsubscribeObservabilityEntries =
    observabilityEntriesInterestRegistry.subscribe((active) => {
      tracker.invalidate();
      if (active) {
        requestObservabilitySnapshotCatchUp();
        return;
      }
      observabilityInterestGeneration += 1;
      observabilityCatchUpGeneration = observabilityInterestGeneration;
      useObservabilityStore.getState().clearEntryCaches();
    });
  const unsubscribeSources = subscribeSources(surface, tracker.invalidate);
  const removeRedeclare = setChatInterestRedeclareHandler(tracker.redeclare);
  const dispose = (): void => {
    unsubscribeSources();
    unsubscribeExpandedRuns();
    unsubscribeObservabilityEntries();
    removeRedeclare();
    unsubscribeTracker();
    tracker.dispose();
    if (running?.dispose === dispose) running = null;
  };
  running = { surface, tracker, dispose };
  tracker.invalidate();
  if (observabilityEntriesInterestRegistry.active()) {
    requestObservabilitySnapshotCatchUp();
  }
  return dispose;
}

export function useChatInterestDeclaration(surface: ChatInterestSurface): void {
  useEffect(() => startChatInterestTracking(surface), [surface]);
}

export function getChatInterest(): ChatInterest | null {
  return running?.tracker.current() ?? null;
}

export function subscribeChatInterest(
  listener: ChatInterestListener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export async function flushChatInterest(): Promise<void> {
  if (!running) throw new Error('Chat interest tracking is not started.');
  await running.tracker.flushNow();
}

export async function warmUpChat(ref: ChatInterestChatRef): Promise<void> {
  if (!running) throw new Error('Chat interest tracking is not started.');
  await running.tracker.warmUp(ref);
}
