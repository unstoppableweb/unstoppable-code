import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { isDaemonRoutableCaller } from './daemon-routable-caller';

interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const FRESH_MS = 10_000;
const SHOWING_MS = 1_500;

interface Refusal {
  readonly key: string;
  readonly window: string;
  readonly scope: string;
  readonly chatId: string;
  readonly reason: string;
  readonly at: number;
  carriedAt?: number;
  readers: number;
}
const refusals = new Map<string, Refusal>();

const scopeOf = ({ projectId, worktreeId }: Scope): string =>
  JSON.stringify([projectId, worktreeId]);
const keyOf = (window: string, scope: Scope, chatId: string): string =>
  JSON.stringify([window, scopeOf(scope), chatId]);

export function notePlanRefusal(
  caller: CanopyCallerDescriptor | undefined,
  scope: Scope,
  chatId: string,
  reason: string | undefined,
): void {
  if (!reason || !isDaemonRoutableCaller(caller)) return;
  const window = caller.clientInstanceId;
  const at = Date.now();
  for (const old of refusals.values())
    if (at - old.at > FRESH_MS && old.readers === 0) refusals.delete(old.key);
  const key = keyOf(window, scope, chatId);
  refusals.set(key, {
    key,
    window,
    scope: scopeOf(scope),
    chatId,
    reason,
    at,
    readers: 0,
  });
}

export function forgetPlanRefusal(
  caller: CanopyCallerDescriptor,
  scope: Scope,
  chatId: string,
): void {
  refusals.delete(keyOf(caller.clientInstanceId, scope, chatId));
}

export interface PlanRefusalsRead {
  readonly tell: (
    chats: readonly { readonly id: string; readonly title: string }[],
  ) => string | undefined;
  readonly end: () => void;
}

export function planRefusalsFor(
  caller: CanopyCallerDescriptor,
  scope: Scope,
): PlanRefusalsRead {
  const now = Date.now();
  const news = [...refusals.values()].filter(
    (refusal) =>
      refusal.window === caller.clientInstanceId &&
      refusal.scope === scopeOf(scope) &&
      now - refusal.at <= FRESH_MS &&
      now - (refusal.carriedAt ?? now) <= SHOWING_MS,
  );
  for (const refusal of news) refusal.readers += 1;
  return {
    tell: (chats) => {
      const told = news.flatMap((refusal) => {
        const chat = chats.find(({ id }) => id === refusal.chatId);
        if (!chat || refusals.get(refusal.key) !== refusal) return [];
        refusal.carriedAt ??= Date.now();
        return [`Plan in "${chat.title}": ${refusal.reason}`];
      });
      return told.length > 0 ? told.join(' ') : undefined;
    },
    end: () => {
      for (const refusal of news) refusal.readers -= 1;
    },
  };
}
