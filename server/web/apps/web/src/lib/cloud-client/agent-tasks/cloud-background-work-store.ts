import { z } from 'zod';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  backgroundWorkSchema,
  type CloudBackgroundWork,
} from '@/lib/cloud/background-work-wire';
import type { ConversationBackgroundWorkState } from '@/lib/cloud-client/session-v2/types';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { extendBackgroundWorkOverWebCore } from './web-core-agent-tasks';

export interface CloudChatBackgroundWork {
  readonly cap: boolean;
  readonly work: CloudBackgroundWork | null;
  readonly canExtend: boolean;
}

export interface CloudBackgroundWorkContext {
  readonly canExtend: boolean;
}

export interface CloudBackgroundWorkStore {
  readonly publish: (
    chatId: string,
    state: ConversationBackgroundWorkState | undefined,
    context: CloudBackgroundWorkContext,
  ) => void;
  readonly get: (chatId: string) => CloudChatBackgroundWork | null;
  readonly extended: (chatId: string, work: CloudBackgroundWork) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly reset: () => void;
}

function instant(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function sameWork(
  left: CloudBackgroundWork | null,
  right: CloudBackgroundWork | null,
): boolean {
  if (left === right) return true;
  return (
    left !== null &&
    right !== null &&
    left.liveTaskCount === right.liveTaskCount &&
    left.capExpiresAt === right.capExpiresAt &&
    left.warnAt === right.warnAt &&
    left.extendable === right.extendable
  );
}

function sameView(
  left: CloudChatBackgroundWork | undefined,
  right: CloudChatBackgroundWork,
): boolean {
  return (
    left !== undefined &&
    left.cap === right.cap &&
    left.canExtend === right.canExtend &&
    sameWork(left.work, right.work)
  );
}

function extensionApplies(
  reported: CloudBackgroundWork | null,
  extended: CloudBackgroundWork,
): boolean {
  const reportedCap = instant(reported?.capExpiresAt ?? null);
  const extendedCap = instant(extended.capExpiresAt);
  return (
    reportedCap !== null && extendedCap !== null && extendedCap > reportedCap
  );
}

export function createCloudBackgroundWorkStore(): CloudBackgroundWorkStore {
  let reportedByChat = new Map<string, CloudChatBackgroundWork>();
  let extendedByChat = new Map<string, CloudBackgroundWork>();
  let viewByChat = new Map<string, CloudChatBackgroundWork>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const refresh = (chatId: string): void => {
    const reported = reportedByChat.get(chatId);
    const extended = extendedByChat.get(chatId);
    if (
      extended !== undefined &&
      (reported === undefined || !extensionApplies(reported.work, extended))
    ) {
      extendedByChat = new Map(extendedByChat);
      extendedByChat.delete(chatId);
    }
    const override = extendedByChat.get(chatId);
    const next =
      reported === undefined
        ? undefined
        : override === undefined
          ? reported
          : { ...reported, work: override };
    const current = viewByChat.get(chatId);
    if (next === undefined) {
      if (current === undefined) return;
      viewByChat = new Map(viewByChat);
      viewByChat.delete(chatId);
      notify();
      return;
    }
    if (sameView(current, next)) return;
    viewByChat = new Map(viewByChat).set(chatId, next);
    notify();
  };
  return {
    publish(chatId, state, context) {
      reportedByChat = new Map(reportedByChat);
      if (state === undefined) reportedByChat.delete(chatId);
      else
        reportedByChat.set(chatId, {
          cap: state.cap,
          work: state.work,
          canExtend: context.canExtend,
        });
      refresh(chatId);
    },
    get: (chatId) => viewByChat.get(chatId) ?? null,
    extended(chatId, work) {
      extendedByChat = new Map(extendedByChat).set(chatId, work);
      refresh(chatId);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      reportedByChat = new Map();
      extendedByChat = new Map();
      if (viewByChat.size === 0) return;
      viewByChat = new Map();
      notify();
    },
  };
}

export const cloudBackgroundWorkStore: CloudBackgroundWorkStore =
  createCloudBackgroundWorkStore();

const extendErrorSchema = z.object({ error: z.string().optional() });

export class CloudBackgroundWorkExtendError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'CloudBackgroundWorkExtendError';
    this.status = status;
  }
}

const keepRunningKeys = new Map<
  string,
  { capExpiresAtMs: number; key: string }
>();

export function keepRunningKey(chatId: string, capExpiresAtMs: number): string {
  const held = keepRunningKeys.get(chatId);
  if (held?.capExpiresAtMs === capExpiresAtMs) return held.key;
  const key = crypto.randomUUID();
  keepRunningKeys.set(chatId, { capExpiresAtMs, key });
  return key;
}

export async function requestCloudBackgroundWorkExtend(
  chatId: string,
  webCore?: WebCoreConnection | null,
  capExpiresAtMs?: number,
): Promise<CloudBackgroundWork> {
  const key =
    capExpiresAtMs === undefined
      ? crypto.randomUUID()
      : keepRunningKey(chatId, capExpiresAtMs);
  const parsed = backgroundWorkSchema.safeParse(
    webCore
      ? await extendBackgroundWorkOverWebCore(
          webCore,
          cloudExternalIdOf(chatId),
          key,
          (status, error) =>
            new CloudBackgroundWorkExtendError(status, error.message),
        )
      : await extendOverRoute(chatId),
  );
  if (!parsed.success)
    throw new CloudBackgroundWorkExtendError(
      502,
      'The server sent an unexpected answer.',
    );
  if (keepRunningKeys.get(chatId)?.key === key) keepRunningKeys.delete(chatId);
  return parsed.data;
}

async function extendOverRoute(chatId: string): Promise<unknown> {
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/background-work/extend`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = extendErrorSchema.safeParse(body);
    throw new CloudBackgroundWorkExtendError(
      response.status,
      (parsed.success ? parsed.data.error : undefined) ??
        `Keep running failed with status ${response.status}`,
    );
  }
  return body;
}
