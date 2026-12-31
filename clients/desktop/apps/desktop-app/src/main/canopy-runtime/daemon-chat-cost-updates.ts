import type {
  ChatRuntimeStatus,
  ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import { costScopeKey, type CostScopeRef } from '@canopy/protocol/cost-view';
import {
  emitCostUpdated,
  isCostScopeWatched,
  watchedCostScopes,
} from '../cost-index/events';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';

const COALESCE_MS = 50;

const RUNNING: Readonly<Record<ChatRuntimeStatus, boolean>> = {
  idle: false,
  queued: false,
  starting: true,
  streaming: true,
  awaiting_input: true,
  completing: true,
  completed: false,
  failed: false,
  cancelled: false,
  interrupted: false,
};

export interface DaemonChatCostUpdates {
  attached(): void;
  event(event: ChatStateChangedEvent): void;
  closed(): void;
}

interface ScopeChats {
  revision: number;
  readonly running: Map<string, boolean>;
}

export function followDaemonChatCosts(): DaemonChatCostUpdates {
  const scopes = new Map<string, ScopeChats>();
  const changed = new Map<string, CostScopeRef>();
  let everyScope = false;
  let ended = false;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const guarded = (run: () => void): void => {
    try {
      run();
    } catch (error) {
      scopes.clear();
      if (failed) return;
      failed = true;
      logMainProcessWarn('[cost] A chat change did not reach the views', error);
    }
  };

  const flush = (): void => {
    timer = undefined;
    const told =
      everyScope && !ended
        ? watchedEntries()
        : Array.from(changed.values()).filter(isCostScopeWatched);
    everyScope = false;
    changed.clear();
    if (told.length > 0) emitCostUpdated({ scopes: told, revision: 0 });
  };
  const schedule = (): void => {
    if (timer !== undefined) return;
    timer = setTimeout(() => guarded(flush), COALESCE_MS);
    timer.unref();
  };

  const forgetClosedViews = (): void => {
    const shown = new Set(
      watchedEntries().map((scope) =>
        chatScopeKey(canonicalDaemonChatScope(scope)),
      ),
    );
    for (const [key, { running }] of Array.from(scopes.entries())) {
      if (shown.has(key)) continue;
      keepRunningOnly(running);
      if (running.size === 0) scopes.delete(key);
    }
  };

  const note = (event: ChatStateChangedEvent): void => {
    const key = chatScopeKey(event);
    const watched = watchedEntries().filter(
      (scope) => chatScopeKey(canonicalDaemonChatScope(scope)) === key,
    );
    const known = scopes.get(key);
    const chats: ScopeChats = known ?? {
      revision: event.baseRevision,
      running: new Map(),
    };
    const { running } = chats;
    let news = false;
    if (event.baseRevision !== chats.revision) {
      running.clear();
      news = true;
    }
    chats.revision = event.revision;
    for (const change of event.changes) {
      if (change.type === 'runtime.patched') {
        const runs = RUNNING[change.runtime.status];
        if (running.get(change.chatId) !== runs) news = true;
        running.set(change.chatId, runs);
      } else if (change.type === 'tab.removed') {
        if (running.get(change.tabId) === true) news = true;
        running.delete(change.tabId);
      }
    }
    if (watched.length === 0) keepRunningOnly(running);
    if (watched.length === 0 && running.size === 0) {
      scopes.delete(key);
      return;
    }
    if (known === undefined) {
      forgetClosedViews();
      scopes.set(key, chats);
    }
    if (!news || watched.length === 0) return;
    for (const scope of watched) changed.set(costScopeKey(scope), scope);
    schedule();
  };

  return {
    attached: (): void =>
      guarded(() => {
        if (ended || watchedEntries().length === 0) return;
        everyScope = true;
        schedule();
      }),
    event: (event): void =>
      guarded(() => {
        if (!ended) note(event);
      }),
    closed: (): void => {
      ended = true;
      scopes.clear();
    },
  };
}

type EntryScope = Extract<CostScopeRef, { readonly kind: 'entry' }>;

function watchedEntries(): EntryScope[] {
  return watchedCostScopes().flatMap((scope) =>
    scope.kind === 'entry' ? [scope] : [],
  );
}

function chatScopeKey(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

function keepRunningOnly(running: Map<string, boolean>): void {
  for (const [chatId, runs] of Array.from(running.entries()))
    if (!runs) running.delete(chatId);
}
