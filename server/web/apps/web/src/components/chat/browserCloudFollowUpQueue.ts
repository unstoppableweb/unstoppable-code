import {
  bindCloudSubmissionTiming,
  cloudSubmissionTiming,
  type CloudTurnSubmissionTiming,
} from '@/lib/cloud-client/cloud-turn-latency';
import type {
  RemoteControlChatSendPayload,
  RemoteControlQueuedMessage,
} from '@canopy/protocol/remote-control/shell';

export interface BrowserCloudQueueEntry {
  readonly id: string;
  readonly enqueuedAtMs: number;
  readonly payload: RemoteControlChatSendPayload;
  readonly editLocked?: boolean;
  /** A refused send's row: only its own explicit retry may drain it. */
  readonly heldForRetry?: boolean;
}

export interface BrowserCloudQueueDrain {
  readonly entry: BrowserCloudQueueEntry;
  readonly index: number;
}

interface BrowserCloudQueueState {
  readonly entries: BrowserCloudQueueEntry[];
  draining?: BrowserCloudQueueDrain;
}

interface BrowserCloudFollowUpQueueOptions {
  readonly createId: () => string;
  readonly now: () => number;
}

function hasAttachments(payload: RemoteControlChatSendPayload): boolean {
  return (
    (payload.fileReferences?.length ?? 0) > 0 ||
    (payload.cloudAttachments?.length ?? 0) > 0 ||
    (payload.attachmentPaths?.length ?? 0) > 0
  );
}

export class BrowserCloudFollowUpQueue {
  private readonly states = new Map<string, BrowserCloudQueueState>();

  constructor(private readonly options: BrowserCloudFollowUpQueueOptions) {}

  enqueue(
    chatId: string,
    payload: RemoteControlChatSendPayload,
  ): BrowserCloudQueueEntry {
    const entry: BrowserCloudQueueEntry = {
      id: this.options.createId(),
      enqueuedAtMs: this.options.now(),
      payload: { ...payload },
    };
    this.state(chatId).entries.push(entry);
    return entry;
  }

  /**
   * Keeps a definitively refused send as exactly one row for `timing`'s
   * request, reusing a row that already carries it. The row survives edits
   * and unlocks but never drains automatically; see {@link beginDrain}.
   */
  holdForRetry(
    chatId: string,
    payload: RemoteControlChatSendPayload,
    timing: CloudTurnSubmissionTiming,
  ): BrowserCloudQueueEntry {
    const state = this.state(chatId);
    const index = state.entries.findIndex(
      (entry) =>
        timing.requestId !== undefined &&
        cloudSubmissionTiming(entry.payload)?.requestId === timing.requestId,
    );
    const existing = state.entries[index];
    if (existing) {
      const held = { ...existing, heldForRetry: true };
      state.entries[index] = held;
      return held;
    }
    const entry: BrowserCloudQueueEntry = {
      id: this.options.createId(),
      enqueuedAtMs: this.options.now(),
      payload: { ...payload },
      heldForRetry: true,
    };
    bindCloudSubmissionTiming(entry.payload, timing);
    state.entries.push(entry);
    return entry;
  }

  project(chatId: string): RemoteControlQueuedMessage[] {
    const state = this.states.get(chatId);
    return (state?.entries ?? []).map((entry) => {
      const isDraining = state?.draining?.entry.id === entry.id;
      return {
        id: entry.id,
        text: entry.payload.text,
        origin: 'portal',
        promptSource: 'human',
        ...(entry.payload.userMessageId
          ? { supersedesUserMessageId: entry.payload.userMessageId }
          : {}),
        enqueuedAtMs: entry.enqueuedAtMs,
        ...(entry.heldForRetry === true ? { retryable: true } : {}),
        ...(entry.editLocked === true || isDraining
          ? { editLocked: true }
          : {}),
        ...(hasAttachments(entry.payload)
          ? {
              hasAttachments: true,
              attachmentEditsPreservePayload: true,
            }
          : {}),
      };
    });
  }

  chatIds(): string[] {
    return [...this.states.keys()];
  }

  find(chatId: string, entryId: string): BrowserCloudQueueEntry | undefined {
    return this.states
      .get(chatId)
      ?.entries.find((entry) => entry.id === entryId);
  }

  hasPending(chatId: string): boolean {
    return (this.states.get(chatId)?.entries.length ?? 0) > 0;
  }

  isHead(chatId: string, entryId: string): boolean {
    return this.states.get(chatId)?.entries[0]?.id === entryId;
  }

  cancel(chatId: string, entryId: string): boolean {
    const state = this.states.get(chatId);
    if (!state || state.draining?.entry.id === entryId) return false;
    const index = state.entries.findIndex((entry) => entry.id === entryId);
    if (index < 0) return false;
    state.entries.splice(index, 1);
    this.deleteEmpty(chatId, state);
    return true;
  }

  edit(chatId: string, entryId: string, text: string): boolean {
    const state = this.states.get(chatId);
    if (!state || state.draining?.entry.id === entryId) return false;
    const index = state.entries.findIndex((entry) => entry.id === entryId);
    const current = state.entries[index];
    if (!current) return false;
    const updatedPayload = { ...current.payload, text };
    const timing = cloudSubmissionTiming(current.payload);
    if (timing !== undefined) bindCloudSubmissionTiming(updatedPayload, timing);
    state.entries[index] = {
      id: current.id,
      enqueuedAtMs: current.enqueuedAtMs,
      payload: updatedPayload,
      ...(current.heldForRetry === true ? { heldForRetry: true } : {}),
    };
    return true;
  }

  setEditLock(chatId: string, entryId: string, locked: boolean): boolean {
    const state = this.states.get(chatId);
    if (!state || state.draining?.entry.id === entryId) return false;
    const index = state.entries.findIndex((entry) => entry.id === entryId);
    const current = state.entries[index];
    if (!current) return false;
    state.entries[index] = {
      id: current.id,
      enqueuedAtMs: current.enqueuedAtMs,
      payload: current.payload,
      ...(locked ? { editLocked: true } : {}),
      ...(current.heldForRetry === true ? { heldForRetry: true } : {}),
    };
    return true;
  }

  /**
   * Starts sending one row: the head, or `entryId` when the user chose it.
   * A held head stops automatic drains until its explicit retry.
   */
  beginDrain(chatId: string, entryId?: string): BrowserCloudQueueDrain | null {
    const state = this.states.get(chatId);
    if (!state || state.draining) return null;
    const index =
      entryId === undefined
        ? 0
        : state.entries.findIndex((entry) => entry.id === entryId);
    const entry = state.entries[index];
    if (
      !entry ||
      entry.editLocked === true ||
      (entryId === undefined && entry.heldForRetry === true)
    )
      return null;
    const draining = { entry, index };
    state.draining = draining;
    return draining;
  }

  completeDrain(chatId: string, entryId: string): boolean {
    const state = this.states.get(chatId);
    if (state?.draining?.entry.id !== entryId) return false;
    const index = state.entries.findIndex((entry) => entry.id === entryId);
    if (index < 0) return false;
    state.entries.splice(index, 1);
    delete state.draining;
    this.deleteEmpty(chatId, state);
    return true;
  }

  restoreDrain(chatId: string, entryId: string): boolean {
    const state = this.states.get(chatId);
    const draining = state?.draining;
    if (!state || draining?.entry.id !== entryId) return false;
    delete state.draining;
    return true;
  }

  isDraining(chatId: string): boolean {
    return this.states.get(chatId)?.draining !== undefined;
  }

  private state(chatId: string): BrowserCloudQueueState {
    const existing = this.states.get(chatId);
    if (existing) return existing;
    const created = { entries: [] };
    this.states.set(chatId, created);
    return created;
  }

  private deleteEmpty(chatId: string, state: BrowserCloudQueueState): void {
    if (state.entries.length === 0 && state.draining === undefined) {
      this.states.delete(chatId);
    }
  }
}

interface BrowserCloudChatLeaseOptions {
  readonly storage: Storage;
  readonly ownerId: string;
  readonly ttlMs: number;
  readonly now: () => number;
}

interface StoredLease {
  readonly ownerId: string;
  readonly expiresAtMs: number;
}

export type BrowserCloudChatLeaseResult =
  | { readonly acquired: true }
  | {
      readonly acquired: false;
      readonly ownerId: string;
      readonly expiresAtMs: number;
    };

const CLOUD_CHAT_LEASE_KEY_PREFIX = 'canopy.cloud-chat-lease.v1.';

export class BrowserCloudChatLease {
  constructor(private readonly options: BrowserCloudChatLeaseOptions) {}

  acquire(chatId: string): BrowserCloudChatLeaseResult {
    const current = this.read(chatId);
    const now = this.options.now();
    if (
      current !== null &&
      current.ownerId !== this.options.ownerId &&
      current.expiresAtMs > now
    ) {
      return { acquired: false, ...current };
    }
    const next = {
      ownerId: this.options.ownerId,
      expiresAtMs: now + this.options.ttlMs,
    };
    if (!this.write(chatId, next)) return { acquired: true };
    const verified = this.read(chatId);
    return verified?.ownerId === this.options.ownerId
      ? { acquired: true }
      : verified === null
        ? { acquired: true }
        : { acquired: false, ...verified };
  }

  refresh(chatId: string): boolean {
    const current = this.read(chatId);
    const now = this.options.now();
    if (
      current !== null &&
      current.ownerId !== this.options.ownerId &&
      current.expiresAtMs > now
    ) {
      return false;
    }
    const next = {
      ownerId: this.options.ownerId,
      expiresAtMs: now + this.options.ttlMs,
    };
    if (!this.write(chatId, next)) return true;
    const verified = this.read(chatId);
    return verified === null || verified.ownerId === this.options.ownerId;
  }

  release(chatId: string): void {
    if (this.read(chatId)?.ownerId !== this.options.ownerId) return;
    try {
      this.options.storage.removeItem(this.key(chatId));
    } catch {
      // localStorage is a best-effort cross-tab guardrail.
    }
  }

  private key(chatId: string): string {
    return `${CLOUD_CHAT_LEASE_KEY_PREFIX}${encodeURIComponent(chatId)}`;
  }

  private read(chatId: string): StoredLease | null {
    try {
      const raw = this.options.storage.getItem(this.key(chatId));
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('ownerId' in parsed) ||
        typeof parsed.ownerId !== 'string' ||
        !('expiresAtMs' in parsed) ||
        typeof parsed.expiresAtMs !== 'number'
      ) {
        return null;
      }
      return { ownerId: parsed.ownerId, expiresAtMs: parsed.expiresAtMs };
    } catch {
      return null;
    }
  }

  private write(chatId: string, lease: StoredLease): boolean {
    try {
      this.options.storage.setItem(this.key(chatId), JSON.stringify(lease));
      return true;
    } catch {
      return false;
    }
  }
}
