import { useEffect } from 'react';
import type {
  ChatInterestChatRef,
  ChatStateChange,
  ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import type {
  ChatInterest,
  ChatInterestListener,
} from '@/lib/chat-interest/tracker';
import { chatInterestRefKey } from '@/lib/chat-interest/tracker';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { chatScopeKey } from './revisioned-sync';
import { registerStaleChatCatchUpResetHandler } from './stale-catch-up-reset';
import { chatStoreApi } from './store-ref';
import {
  isPairedSessionOver,
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
} from './paired-computer/connection-store';
import {
  installTranscriptPage,
  loadChatTranscriptPage,
  TRANSCRIPT_PAGE_LOAD_ERROR,
} from './transcript-pages';
import {
  replayRecordedChanges,
  startTranscriptReadRecording,
  transcriptReadRecordings,
  type TranscriptReadRecording,
} from './transcript-read-recording';

export interface StaleChatCatchUpHost {
  current(): ChatInterest | null;
  subscribe(listener: ChatInterestListener): () => void;
  flush(): Promise<void>;
}

export interface StaleChatCatchUpState {
  readonly loading: boolean;
  readonly error: string | null;
}

interface Recording {
  readonly read: TranscriptReadRecording;
  cancelled: boolean;
}

interface PublishedCatchUpEntry {
  readonly target: ChatInterestChatRef;
  readonly state: StaleChatCatchUpState;
}

const recordings = new Map<string, Recording>();
const states = new Map<string, PublishedCatchUpEntry>();
const listeners = new Set<() => void>();
const checkCallbacks = new Set<() => void>();
const idle: StaleChatCatchUpState = { loading: false, error: null };

export function getStaleChatCatchUpState(
  target: ChatInterestChatRef,
): StaleChatCatchUpState {
  return states.get(chatInterestRefKey(target))?.state ?? idle;
}

export function isStaleChatCatchUpRunning(
  target: ChatInterestChatRef,
): boolean {
  return recordings.has(chatInterestRefKey(target));
}

export function subscribeStaleChatCatchUp(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function publish(
  target: ChatInterestChatRef,
  state: StaleChatCatchUpState,
): void {
  const key = chatInterestRefKey(target);
  if (!state.loading && state.error === null) states.delete(key);
  else states.set(key, { target, state });
  listeners.forEach((listener) => listener());
}

export function clearFailedStaleChatCatchUpForScope(
  projectId: string,
  worktreeId: string,
): void {
  let changed = false;
  for (const [key, entry] of Array.from(states.entries())) {
    if (
      entry.target.projectId === projectId &&
      entry.target.worktreeId === worktreeId &&
      !entry.state.loading &&
      entry.state.error !== null &&
      !recordings.has(key)
    ) {
      states.delete(key);
      changed = true;
    }
  }
  if (!changed) return;
  listeners.forEach((listener) => listener());
  checkCallbacks.forEach((check) => check());
}

registerStaleChatCatchUpResetHandler(clearFailedStaleChatCatchUpForScope);

registerPairedTeardown('stale chat catch-ups', (drops) => {
  let changed = false;
  for (const [key, recording] of Array.from(recordings.entries()))
    if (drops(recording.read.target.projectId)) {
      recording.cancelled = true;
      recordings.delete(key);
      changed = true;
    }
  for (const [key, entry] of Array.from(states.entries()))
    if (drops(entry.target.projectId)) {
      states.delete(key);
      changed = true;
    }
  if (changed) listeners.forEach((listener) => listener());
});

export function recordStaleChatCatchUpChanges(
  event: ChatStateChangedEvent,
): void {
  for (const recording of Array.from(transcriptReadRecordings)) {
    const { target } = recording;
    if (
      target.projectId !== event.projectId ||
      target.worktreeId !== event.worktreeId
    )
      continue;
    let pending: ChatStateChange[] = [];
    for (const change of event.changes) {
      if (
        change.type === 'tab.upserted' &&
        change.tab.id === target.chatId &&
        change.tab.transcriptLoaded !== false
      ) {
        recording.generation += 1;
      }
      if (!('chatId' in change) || change.chatId !== target.chatId) continue;
      switch (change.type) {
        case 'messages.omitted':
        case 'messages.replaced':
          recording.generation += 1;
          break;
        case 'message.upserted':
        case 'message.removed':
          pending.push(change);
          break;
        case 'transcript.updated':
          if (change.reset) recording.generation += 1;
          pending.push(change);
          recording.changes.push({
            revision: change.transcript.transcriptRevision,
            changes: pending,
          });
          pending = [];
          break;
      }
    }
    if (pending.length) {
      recording.changes.push({
        revision: Number.POSITIVE_INFINITY,
        changes: pending,
      });
    }
  }
}

export function invalidateStaleChatCatchUpScope(
  projectId: string,
  worktreeId: string,
): void {
  for (const recording of Array.from(transcriptReadRecordings)) {
    if (
      recording.target.projectId === projectId &&
      recording.target.worktreeId === worktreeId
    ) {
      recording.generation += 1;
    }
  }
}

class RestartCatchUp extends Error {}

export async function catchUpStaleChat(
  target: ChatInterestChatRef,
  flushInterest: () => Promise<void>,
  options?: { readonly userAsked?: boolean },
): Promise<void> {
  const key = chatInterestRefKey(target);
  if (recordings.has(key)) return;
  const endedBeforeRead = (): boolean => {
    const paired = pairedComputerConnectionForProject(
      usePairedComputerConnectionStore.getState(),
      target.projectId,
    );
    const ended =
      options?.userAsked !== true &&
      paired !== undefined &&
      isPairedSessionOver(paired.state);
    if (ended && recordings.has(key)) publish(target, idle);
    return ended;
  };
  if (endedBeforeRead()) return;
  const api = chatStoreApi();
  const scopeKey = chatScopeKey(target.projectId, target.worktreeId);
  const read = startTranscriptReadRecording(target);
  const recording: Recording = { read, cancelled: false };
  recordings.set(key, recording);
  const cached = api
    .getState()
    .worktreeChats[scopeKey]?.tabs.find((tab) => tab.id === target.chatId)
    ?.messages.length;
  publish(target, { loading: !cached, error: null });
  const timer = setTimeout(() => {
    if (!recording.cancelled) publish(target, { loading: true, error: null });
  }, 300);
  try {
    await flushInterest();
    if (recording.cancelled) return;
    if (api.getState().chatStateSync[scopeKey]?.phase !== 'live') {
      if (endedBeforeRead()) return;
      const result = await api
        .getState()
        .hydrateChatScopeRevisioned(target.projectId, target.worktreeId);
      if (result !== 'installed') throw new Error(TRANSCRIPT_PAGE_LOAD_ERROR);
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (recording.cancelled) return;
      if (endedBeforeRead()) return;
      read.changes = [];
      const generation = read.generation;
      try {
        await loadChatTranscriptPage(target, false, undefined, {
          catchUp: (current, page) => {
            if (recording.cancelled || generation !== read.generation)
              throw new RestartCatchUp();
            const next = replayRecordedChanges(
              installTranscriptPage(current, page, false),
              current,
              page,
              read,
            );
            delete next.transcriptStale;
            return next;
          },
        });
        if (!recording.cancelled) publish(target, idle);
        return;
      } catch (error) {
        if (!(error instanceof RestartCatchUp) || attempt === 2) throw error;
      }
    }
  } catch {
    if (!recording.cancelled)
      publish(target, { loading: false, error: TRANSCRIPT_PAGE_LOAD_ERROR });
    throw new Error(TRANSCRIPT_PAGE_LOAD_ERROR);
  } finally {
    clearTimeout(timer);
    transcriptReadRecordings.delete(read);
    if (recordings.get(key) === recording) recordings.delete(key);
  }
}

export function startStaleChatCatchUp(host: StaleChatCatchUpHost): () => void {
  const api = chatStoreApi();
  let focused = new Set<string>();
  const check = (): void => {
    const refs = host.current()?.focused ?? [];
    const previous = focused;
    focused = new Set(refs.map(chatInterestRefKey));
    const storeState = api.getState();
    for (const target of refs) {
      const scopeKey = chatScopeKey(target.projectId, target.worktreeId);
      if (storeState.chatStateSync[scopeKey]?.phase === 'refreshing') {
        continue;
      }
      const tab = storeState.worktreeChats[scopeKey]?.tabs.find(
        (tab) => tab.id === target.chatId,
      );
      if (
        tab?.transcriptStale &&
        (!previous.has(chatInterestRefKey(target)) ||
          !states.has(chatInterestRefKey(target)))
      ) {
        void catchUpStaleChat(target, () => host.flush()).catch(
          () => undefined,
        );
      }
    }
  };
  checkCallbacks.add(check);
  const unsubscribeInterest = host.subscribe(check);
  const unsubscribeStore = api.subscribe((state, previous) => {
    if (
      state.worktreeChats !== previous.worktreeChats ||
      state.chatStateSync !== previous.chatStateSync
    ) {
      check();
    }
  });
  check();
  return (): void => {
    checkCallbacks.delete(check);
    unsubscribeInterest();
    unsubscribeStore();
    for (const [key, recording] of Array.from(recordings.entries())) {
      recording.cancelled = true;
      recordings.delete(key);
    }
    states.clear();
  };
}

export function useStaleChatCatchUp(host: StaleChatCatchUpHost): void {
  useEffect(() => startStaleChatCatchUp(host), [host]);
}
