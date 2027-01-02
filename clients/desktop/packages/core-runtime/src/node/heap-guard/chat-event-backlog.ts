/// <reference lib="es2021.weakref" />
import type { MemoryComponentReading } from './memory-components';

export interface ChatEventBacklogObserver {
  onCharge(bytesDelta: number, eventsDelta: number): void;
}

export interface ChatEventBacklogLimits {
  readonly perChatBytes: number;
  readonly totalBytes: number;
}

export const DEFAULT_CHAT_EVENT_BACKLOG_LIMITS: ChatEventBacklogLimits =
  Object.freeze({
    perChatBytes: 64 * 1024 * 1024,
    totalBytes: 512 * 1024 * 1024,
  });

const RELEASE_FRACTION = 0.5;

export type ChatEventBacklogScope = 'chat' | 'total';

export type ChatEventBacklogCapEvent =
  | {
      readonly kind: 'capped';
      readonly chatKey: string;
      readonly providerType: string;
      readonly scope: ChatEventBacklogScope;
      readonly chatBytes: number;
      readonly chatEvents: number;
      readonly totalBytes: number;
      readonly limitBytes: number;
      readonly mergedEvents: number;
    }
  | {
      readonly kind: 'drained';
      readonly chatKey: string;
      readonly providerType: string;
      readonly cappedMs: number;
      readonly peakChatBytes: number;
      readonly mergedEvents: number;
    };

interface ChatBacklog {
  bytes: number;
  events: number;
  providerType: string;
  capped?: {
    since: number;
    peakBytes: number;
    mergedEvents: number;
  };
}

let limits: ChatEventBacklogLimits = DEFAULT_CHAT_EVENT_BACKLOG_LIMITS;
const chats = new Map<string, ChatBacklog>();
const cappedChatKeys = new Set<string>();
let totalBytes = 0;
let totalEvents = 0;
let capHits = 0;
let mergedEvents = 0;
let reclaimedGates = 0;
let generation = 0;
const listeners = new Set<(event: ChatEventBacklogCapEvent) => void>();

function emit(event: ChatEventBacklogCapEvent): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch {}
  }
}

function forgetIfIdle(chatKey: string, chat: ChatBacklog): void {
  if (chat.events === 0 && chat.bytes === 0 && !chat.capped)
    chats.delete(chatKey);
}

function releaseIfDrained(chatKey: string, chat: ChatBacklog): void {
  if (!chat.capped) return;
  if (
    chat.bytes > limits.perChatBytes * RELEASE_FRACTION ||
    totalBytes > limits.totalBytes * RELEASE_FRACTION
  )
    return;
  const { since, peakBytes, mergedEvents: merged } = chat.capped;
  chat.capped = undefined;
  cappedChatKeys.delete(chatKey);
  emit({
    kind: 'drained',
    chatKey,
    providerType: chat.providerType,
    cappedMs: Math.max(0, Date.now() - since),
    peakChatBytes: peakBytes,
    mergedEvents: merged,
  });
  forgetIfIdle(chatKey, chat);
}

function applyCharge(
  chatKey: string,
  providerType: string | undefined,
  bytesDelta: number,
  eventsDelta: number,
): void {
  let chat = chats.get(chatKey);
  if (!chat) {
    if (bytesDelta <= 0 && eventsDelta <= 0) return;
    chat = { bytes: 0, events: 0, providerType: providerType ?? 'unknown' };
    chats.set(chatKey, chat);
  }
  chat.bytes = Math.max(0, chat.bytes + bytesDelta);
  chat.events = Math.max(0, chat.events + eventsDelta);
  totalBytes = Math.max(0, totalBytes + bytesDelta);
  totalEvents = Math.max(0, totalEvents + eventsDelta);
  if (chat.capped && chat.bytes > chat.capped.peakBytes)
    chat.capped.peakBytes = chat.bytes;
  if (bytesDelta < 0) {
    for (const key of Array.from(cappedChatKeys)) {
      const capped = chats.get(key);
      if (capped) releaseIfDrained(key, capped);
      else cappedChatKeys.delete(key);
    }
  }
  forgetIfIdle(chatKey, chat);
}

interface GateCharges {
  readonly chatKey: string;
  readonly generation: number;
  bytes: number;
  events: number;
}

const collectedGates = new FinalizationRegistry<GateCharges>((charges) => {
  if (charges.generation !== generation) return;
  if (charges.bytes === 0 && charges.events === 0) return;
  reclaimedGates += 1;
  applyCharge(charges.chatKey, undefined, -charges.bytes, -charges.events);
});

export function chatEventBacklogObserver(
  chatKey: string,
  providerType: string | undefined,
): ChatEventBacklogObserver {
  const charges: GateCharges = { chatKey, generation, bytes: 0, events: 0 };
  const observer: ChatEventBacklogObserver = {
    onCharge(bytesDelta, eventsDelta): void {
      if (charges.generation !== generation) return;
      charges.bytes = Math.max(0, charges.bytes + bytesDelta);
      charges.events = Math.max(0, charges.events + eventsDelta);
      applyCharge(chatKey, providerType, bytesDelta, eventsDelta);
    },
  };
  collectedGates.register(observer, charges);
  return observer;
}

export function chatEventBacklogExceeded(
  chatKey: string,
  bytes: number,
): ChatEventBacklogScope | undefined {
  const chat = chats.get(chatKey);
  if ((chat?.bytes ?? 0) + bytes > limits.perChatBytes) return 'chat';
  if (totalBytes + bytes > limits.totalBytes) return 'total';
  return undefined;
}

export function noteChatEventMerged(chatKey: string): void {
  mergedEvents += 1;
  const capped = chats.get(chatKey)?.capped;
  if (capped) capped.mergedEvents += 1;
}

export function noteChatEventBacklogCapped(
  chatKey: string,
  scope: ChatEventBacklogScope,
  providerType: string | undefined,
): void {
  let chat = chats.get(chatKey);
  if (!chat) {
    chat = { bytes: 0, events: 0, providerType: providerType ?? 'unknown' };
    chats.set(chatKey, chat);
  }
  if (chat.capped) return;
  capHits += 1;
  chat.capped = { since: Date.now(), peakBytes: chat.bytes, mergedEvents: 0 };
  cappedChatKeys.add(chatKey);
  emit({
    kind: 'capped',
    chatKey,
    providerType: chat.providerType,
    scope,
    chatBytes: chat.bytes,
    chatEvents: chat.events,
    totalBytes,
    limitBytes: scope === 'chat' ? limits.perChatBytes : limits.totalBytes,
    mergedEvents: 0,
  });
}

export function isChatEventBacklogCapped(chatKey: string): boolean {
  return (
    chats.get(chatKey)?.capped !== undefined || totalBytes > limits.totalBytes
  );
}

export function onChatEventBacklogCap(
  listener: (event: ChatEventBacklogCapEvent) => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function chatEventBacklogSnapshot(): {
  bytes: number;
  events: number;
  chats: number;
  maxChatBytes: number;
  cappedChats: number;
  capHits: number;
  mergedEvents: number;
  reclaimedGates: number;
  perChatLimitBytes: number;
  totalLimitBytes: number;
} {
  let maxChatBytes = 0;
  let cappedChats = 0;
  for (const chat of chats.values()) {
    maxChatBytes = Math.max(maxChatBytes, chat.bytes);
    if (chat.capped) cappedChats += 1;
  }
  return {
    bytes: totalBytes,
    events: totalEvents,
    chats: chats.size,
    maxChatBytes,
    cappedChats,
    capHits,
    mergedEvents,
    reclaimedGates,
    perChatLimitBytes: limits.perChatBytes,
    totalLimitBytes: limits.totalBytes,
  };
}

export function chatEventBacklogMemoryReading(): MemoryComponentReading {
  const snapshot = chatEventBacklogSnapshot();
  return {
    bytes: snapshot.bytes,
    items: snapshot.events,
    chats: snapshot.chats,
    maxChatBytes: snapshot.maxChatBytes,
    cappedChats: snapshot.cappedChats,
    capHits: snapshot.capHits,
    mergedEvents: snapshot.mergedEvents,
    reclaimedGates: snapshot.reclaimedGates,
  };
}

export const chatEventBacklogTestExports = {
  setLimits(next: ChatEventBacklogLimits | undefined): void {
    limits = next ?? DEFAULT_CHAT_EVENT_BACKLOG_LIMITS;
  },
  reset(): void {
    limits = DEFAULT_CHAT_EVENT_BACKLOG_LIMITS;
    generation += 1;
    chats.clear();
    cappedChatKeys.clear();
    totalBytes = 0;
    totalEvents = 0;
    capHits = 0;
    mergedEvents = 0;
    reclaimedGates = 0;
  },
};
