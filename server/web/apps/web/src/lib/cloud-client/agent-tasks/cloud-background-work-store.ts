/**
 * Background work per cloud chat (CAN-5280, security B1): what Core reports
 * about a chat's live background work and its no-user-activity cap, the
 * capability that gates the composer warning, and whether this viewer may
 * keep the work running. Only v2 chats report it.
 */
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
  /** Core reports the cap and accepts Keep running (`backgroundWorkCap`). */
  readonly cap: boolean;
  /** Live background work; null when none runs. */
  readonly work: CloudBackgroundWork | null;
  /** This viewer may prompt the chat, so may keep its work running. */
  readonly canExtend: boolean;
}

/** What the conversation says beside Core's report. */
export interface CloudBackgroundWorkContext {
  readonly canExtend: boolean;
}

export interface CloudBackgroundWorkStore {
  /**
   * Records a chat's background work as its conversation reports it;
   * `undefined` when its Core reports none.
   */
  readonly publish: (
    chatId: string,
    state: ConversationBackgroundWorkState | undefined,
    context: CloudBackgroundWorkContext,
  ) => void;
  readonly get: (chatId: string) => CloudChatBackgroundWork | null;
  /** Shows the cap Keep running moved before the stream reports it. */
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

/**
 * Whether an extend's answer is newer than the reported cap: both count down
 * the same parked work, and the extend moved the cap later.
 */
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

/** The page's one store; `useCloudWorkspaces` resets it when the account changes. */
export const cloudBackgroundWorkStore: CloudBackgroundWorkStore =
  createCloudBackgroundWorkStore();

const extendErrorSchema = z.object({ error: z.string().optional() });

/** A Keep running the server refused. */
export class CloudBackgroundWorkExtendError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'CloudBackgroundWorkExtendError';
    this.status = status;
  }
}

/**
 * The idempotency key of each chat's Keep running, by the cap it moves (CAN-7194).
 * Pressing it again against the same cap is the same action, so it reuses the
 * key: the web core replays an extension that landed without its answer
 * rather than extending twice. A landed extension, or a cap that moved, starts
 * a new action.
 */
const keepRunningKeys = new Map<
  string,
  { capExpiresAtMs: number; key: string }
>();

/** The key Keep running sends for `chatId` against the cap ending at `capExpiresAtMs`. */
export function keepRunningKey(chatId: string, capExpiresAtMs: number): string {
  const held = keepRunningKeys.get(chatId);
  if (held?.capExpiresAtMs === capExpiresAtMs) return held.key;
  const key = crypto.randomUUID();
  keepRunningKeys.set(chatId, { capExpiresAtMs, key });
  return key;
}

/** Asks the server to keep the chat's background work running for longer. */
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
