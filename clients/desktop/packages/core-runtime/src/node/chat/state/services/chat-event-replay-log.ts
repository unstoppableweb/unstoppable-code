import { randomUUID } from 'node:crypto';
import type { CanopyStreamCursor } from '@canopy/protocol/canopy-core';
import type {
  ChatStateChangedEvent,
  ChatStateCommandPort,
} from '@canopy/agent-transcript/chat-state/types';
import {
  CHAT_EVENT_WINDOW_MAX_BYTES,
  chatEventSize,
} from './chat-event-resume-window';

export type ChatEventReplaySource = Pick<ChatStateCommandPort, 'subscribe'>;

export interface ChatEventReplayScope {
  projectId: string;
  worktreeId: string;
}

export interface ChatEventReplayLimits {
  perScope: number;
  total: number;
  scopes: number;
  eventIds: number;
  totalBytes: number;
}

export type ChatEventReplayResume =
  | { kind: 'replay'; epoch: string; events: readonly ChatStateChangedEvent[] }
  | {
      kind: 'snapshot_required';
      reason: 'foreign_epoch' | 'expired' | 'ahead';
    };

export interface ChatEventReplayListener {
  event(event: ChatStateChangedEvent, epoch: string): void;
  reset(): void;
}

export interface ChatEventReplayLog {
  attach(): boolean;
  beginSnapshot(
    scope: ChatEventReplayScope,
  ): (revision: number) => CanopyStreamCursor;
  resume(
    scope: ChatEventReplayScope,
    cursor: CanopyStreamCursor | null,
  ): ChatEventReplayResume;
  follow(
    scope: ChatEventReplayScope,
    listener: ChatEventReplayListener,
  ): () => void;
  dispose(): void;
}

interface ScopeRecord {
  epoch: string;
  floor: number | null;
  lastSeen: number | null;
  handedOut: number | null;
  entries: ChatStateChangedEvent[];
  eventIds: Set<string>;
  listeners: Set<ChatEventReplayListener>;
}

const DEFAULT_LIMITS: ChatEventReplayLimits = {
  perScope: 128,
  total: 256,
  scopes: 1024,
  eventIds: 256,
  totalBytes: CHAT_EVENT_WINDOW_MAX_BYTES,
};

function scopeKey(scope: ChatEventReplayScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

export function createChatEventReplayLog(
  getPort: () => ChatEventReplaySource | null,
  options: {
    limits?: Partial<ChatEventReplayLimits>;
    createId?: () => string;
  } = {},
): ChatEventReplayLog {
  const limits: ChatEventReplayLimits = {
    ...DEFAULT_LIMITS,
    ...options.limits,
  };
  if (
    Object.values(limits).some(
      (value) => !Number.isInteger(value) || value <= 0,
    )
  )
    throw new RangeError('Chat event replay limits must be positive integers.');
  const logId = (options.createId ?? randomUUID)();
  let counter = 0;
  const nextEpoch = (): string => `chat-${logId}-${++counter}`;
  const records = new Map<string, ScopeRecord>();
  let fifo: Array<{ key: string; event: ChatStateChangedEvent | null }> = [];
  const retained = new Map<
    ChatStateChangedEvent,
    { bytes: number; slot: { event: ChatStateChangedEvent | null } }
  >();
  let retainedBytes = 0;
  const release = (event: ChatStateChangedEvent): void => {
    const known = retained.get(event);
    if (!known) return;
    retainedBytes -= known.bytes;
    known.slot.event = null;
    retained.delete(event);
  };
  let attachedPort: ChatEventReplaySource | null = null;
  let unsubscribe: (() => void) | null = null;

  const touch = (key: string, record: ScopeRecord): void => {
    records.delete(key);
    records.set(key, record);
  };
  const dropEntries = (record: ScopeRecord): void => {
    for (const entry of record.entries) release(entry);
    record.entries = [];
  };
  const evictScopes = (keep: string | null): void => {
    while (records.size > limits.scopes) {
      let evicted = false;
      for (const [candidateKey, candidate] of records) {
        if (candidateKey === keep || candidate.listeners.size > 0) continue;
        dropEntries(candidate);
        records.delete(candidateKey);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  };
  const recordFor = (key: string): ScopeRecord => {
    const existing = records.get(key);
    if (existing) {
      touch(key, existing);
      return existing;
    }
    const record: ScopeRecord = {
      epoch: nextEpoch(),
      floor: null,
      lastSeen: null,
      handedOut: null,
      entries: [],
      eventIds: new Set<string>(),
      listeners: new Set<ChatEventReplayListener>(),
    };
    records.set(key, record);
    evictScopes(key);
    return record;
  };
  const shiftOldest = (record: ScopeRecord): void => {
    const shifted = record.entries.shift();
    if (!shifted) return;
    release(shifted);
    record.floor = Math.max(record.floor ?? shifted.revision, shifted.revision);
  };
  const resetListeners = (record: ScopeRecord): void => {
    const listeners = Array.from(record.listeners);
    record.listeners.clear();
    for (const listener of listeners)
      try {
        listener.reset();
      } catch {}
  };
  const rotate = (record: ScopeRecord): void => {
    record.epoch = nextEpoch();
    dropEntries(record);
    record.eventIds.clear();
    record.floor = null;
    record.lastSeen = null;
    record.handedOut = null;
    resetListeners(record);
  };
  const forgetAll = (): void => {
    for (const record of records.values()) resetListeners(record);
    records.clear();
    retained.clear();
    retainedBytes = 0;
    fifo = [];
  };

  const append = (event: ChatStateChangedEvent): void => {
    try {
      if (!(event.revision > event.baseRevision)) return;
      const key = scopeKey(event);
      const record = recordFor(key);
      if (record.eventIds.has(event.eventId)) return;
      const known = record.lastSeen ?? record.floor;
      if (known !== null && event.baseRevision < known) {
        rotate(record);
        record.floor = event.baseRevision;
      } else {
        if (known === null) record.floor = event.baseRevision;
        else if (event.baseRevision > known) {
          dropEntries(record);
          record.floor = event.baseRevision;
        }
      }
      record.entries.push(event);
      record.lastSeen = event.revision;
      record.eventIds.add(event.eventId);
      if (record.eventIds.size > limits.eventIds) {
        const oldest = record.eventIds.values().next();
        if (!oldest.done) record.eventIds.delete(oldest.value);
      }
      const slot = { key, event };
      const bytes = chatEventSize(event);
      retained.set(event, { bytes, slot });
      retainedBytes += bytes;
      fifo.push(slot);
      while (record.entries.length > limits.perScope) shiftOldest(record);
      while (
        retained.size > limits.total ||
        (retainedBytes > limits.totalBytes && retained.size > 0)
      ) {
        const slot = fifo.shift();
        if (!slot) break;
        if (slot.event === null) continue;
        const owner = records.get(slot.key);
        if (owner?.entries[0] === slot.event) shiftOldest(owner);
      }
      if (fifo.length > limits.total * 2)
        fifo = fifo.filter((slot) => slot.event !== null);
      evictScopes(key);
      for (const listener of Array.from(record.listeners))
        try {
          listener.event(event, record.epoch);
        } catch {}
    } catch {}
  };
  const queued: ChatStateChangedEvent[] = [];
  let publishing = false;
  const onEvent = (event: ChatStateChangedEvent): void => {
    queued.push(event);
    if (publishing) return;
    publishing = true;
    try {
      for (let next = queued.shift(); next; next = queued.shift()) append(next);
    } finally {
      publishing = false;
    }
  };

  return {
    attach: (): boolean => {
      const port = getPort();
      if (!port) return false;
      if (port === attachedPort) return true;
      if (attachedPort) {
        unsubscribe?.();
        unsubscribe = null;
        forgetAll();
      }
      attachedPort = port;
      unsubscribe = port.subscribe(onEvent);
      return true;
    },
    beginSnapshot: (scope) => {
      const key = scopeKey(scope);
      const sampledRecord = recordFor(key);
      const sampledEpoch = sampledRecord.epoch;
      const known = sampledRecord.lastSeen ?? sampledRecord.floor;
      const highest = Math.max(
        sampledRecord.lastSeen ?? -1,
        sampledRecord.handedOut ?? -1,
      );
      return (revision): CanopyStreamCursor => {
        const record = recordFor(key);
        if (record.epoch !== sampledEpoch)
          return { daemonEpoch: sampledEpoch, sequence: revision };
        if ((known ?? 0) === 0 && record.lastSeen !== null)
          return { daemonEpoch: nextEpoch(), sequence: revision };
        if (revision < highest) {
          rotate(record);
          record.floor = revision;
        } else if (record.floor === null) record.floor = revision;
        record.handedOut = Math.max(record.handedOut ?? revision, revision);
        return { daemonEpoch: record.epoch, sequence: revision };
      };
    },
    resume: (scope, cursor): ChatEventReplayResume => {
      const key = scopeKey(scope);
      if (cursor === null) {
        const record = recordFor(key);
        const last = record.entries[record.entries.length - 1];
        return {
          kind: 'replay',
          epoch: record.epoch,
          events: last ? [last] : [],
        };
      }
      const record = records.get(key);
      if (!record || cursor.daemonEpoch !== record.epoch)
        return { kind: 'snapshot_required', reason: 'foreign_epoch' };
      if (
        cursor.sequence >
        Math.max(record.lastSeen ?? -1, record.handedOut ?? -1)
      )
        return { kind: 'snapshot_required', reason: 'ahead' };
      if (record.floor === null || cursor.sequence < record.floor)
        return { kind: 'snapshot_required', reason: 'expired' };
      touch(key, record);
      return {
        kind: 'replay',
        epoch: record.epoch,
        events: record.entries.filter(
          (entry) => entry.revision > cursor.sequence,
        ),
      };
    },
    follow: (scope, listener): (() => void) => {
      const record = recordFor(scopeKey(scope));
      record.listeners.add(listener);
      return (): void => {
        record.listeners.delete(listener);
        evictScopes(null);
      };
    },
    dispose: (): void => {
      unsubscribe?.();
      unsubscribe = null;
      records.clear();
      retained.clear();
      retainedBytes = 0;
      fifo = [];
      queued.length = 0;
      attachedPort = null;
    },
  };
}
