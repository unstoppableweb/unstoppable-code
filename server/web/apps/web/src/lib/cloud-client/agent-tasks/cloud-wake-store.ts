import type { WakeParkedReason } from '@canopy/ui-shared/components';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { resumeWakesOverWebCore } from './web-core-agent-tasks';

export interface CloudWakeParked {
  readonly reason: WakeParkedReason;
  readonly since: string;
  readonly canResume: boolean;
}

export interface CloudWakeStore {
  readonly publish: (
    chatId: string,
    parked: { readonly reason: string; readonly since: string } | null,
    canResume: boolean,
  ) => void;
  readonly parked: (chatId: string) => CloudWakeParked | null;
  readonly resumed: (chatId: string, since: string) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly reset: () => void;
}

function reasonOf(reason: string): WakeParkedReason {
  return reason === 'consecutive_limit' ||
    reason === 'daily_limit' ||
    reason === 'delegation_limit'
    ? reason
    : 'other';
}

export function createCloudWakeStore(): CloudWakeStore {
  let parkedByChat = new Map<string, CloudWakeParked>();
  let resumedSince = new Map<string, string>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const set = (chatId: string, next: CloudWakeParked | null): void => {
    const current = parkedByChat.get(chatId) ?? null;
    if (
      current === next ||
      (current !== null &&
        next !== null &&
        current.reason === next.reason &&
        current.since === next.since &&
        current.canResume === next.canResume)
    )
      return;
    parkedByChat = new Map(parkedByChat);
    if (next === null) parkedByChat.delete(chatId);
    else parkedByChat.set(chatId, next);
    notify();
  };
  return {
    publish(chatId, parked, canResume) {
      if (parked === null) {
        resumedSince.delete(chatId);
        set(chatId, null);
        return;
      }
      if (resumedSince.get(chatId) === parked.since) return;
      set(chatId, {
        reason: reasonOf(parked.reason),
        since: parked.since,
        canResume,
      });
    },
    parked: (chatId) => parkedByChat.get(chatId) ?? null,
    resumed(chatId, since) {
      resumedSince = new Map(resumedSince).set(chatId, since);
      if (parkedByChat.get(chatId)?.since === since) set(chatId, null);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      resumedSince = new Map();
      if (parkedByChat.size === 0) return;
      parkedByChat = new Map();
      notify();
    },
  };
}

export const cloudWakeStore: CloudWakeStore = createCloudWakeStore();

export async function requestCloudWakeResume(
  chatId: string,
  webCore?: WebCoreConnection | null,
): Promise<void> {
  if (webCore)
    return resumeWakesOverWebCore(
      webCore,
      cloudExternalIdOf(chatId),
      (status) => new Error(`Wake resume failed with status ${status}`),
    );
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/wake/resume`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  if (!response.ok)
    throw new Error(`Wake resume failed with status ${response.status}`);
}
