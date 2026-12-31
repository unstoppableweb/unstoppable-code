'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { RemoteControlChatMessage } from '@canopy/protocol';
import type { ChatVisualHost, ChatVisualOwner } from './chat-visual-host';
import { chatVisualOwnerKey } from './chat-visual-reader';
import { readChatToolResultVisual } from './ChatToolResultPart';

export type ChatVisualsSource = {
  owners: readonly ChatVisualOwner[];
  host: ChatVisualHost;
};

export type ChatVisualReveal = { toolUseId: string; request: number };

type Entry = {
  source: ChatVisualsSource | null;
  reveal: ChatVisualReveal | null;
  listeners: Set<() => void>;
};

const MAX_UNWATCHED_ENTRIES = 64;

const entries = new Map<string, Entry>();
let nextRevealRequest = 1;

function entryFor(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { source: null, reveal: null, listeners: new Set() };
    entries.set(key, entry);
  } else {
    entries.delete(key);
    entries.set(key, entry);
  }
  if (entries.size > MAX_UNWATCHED_ENTRIES) {
    for (const [candidateKey, candidate] of entries) {
      if (entries.size <= MAX_UNWATCHED_ENTRIES) break;
      if (candidate !== entry && candidate.listeners.size === 0)
        entries.delete(candidateKey);
    }
  }
  return entry;
}

function notify(entry: Entry): void {
  for (const listener of [...entry.listeners]) listener();
}

function sameSource(
  left: ChatVisualsSource | null,
  right: ChatVisualsSource,
): boolean {
  return (
    left !== null &&
    left.host === right.host &&
    left.owners.length === right.owners.length &&
    left.owners.every((owner, index) => {
      const other = right.owners[index];
      return (
        owner === other ||
        chatVisualOwnerKey(owner) === chatVisualOwnerKey(other)
      );
    })
  );
}

export function publishChatVisuals(
  key: string,
  source: ChatVisualsSource,
): void {
  const entry = entryFor(key);
  if (sameSource(entry.source, source)) return;
  entry.source = source;
  notify(entry);
}

export function requestChatVisualReveal(key: string, toolUseId: string): void {
  const entry = entryFor(key);
  entry.reveal = { toolUseId, request: nextRevealRequest };
  nextRevealRequest += 1;
  notify(entry);
}

function subscribe(key: string, listener: () => void): () => void {
  const entry = entryFor(key);
  entry.listeners.add(listener);
  return (): void => {
    entry.listeners.delete(listener);
  };
}

export function useChatVisualsSource(key: string): ChatVisualsSource | null {
  const subscribeToKey = useCallback(
    (listener: () => void) => subscribe(key, listener),
    [key],
  );
  const snapshot = useCallback(() => entries.get(key)?.source ?? null, [key]);
  return useSyncExternalStore(subscribeToKey, snapshot, snapshot);
}

export function useChatVisualReveal(key: string): ChatVisualReveal | null {
  const subscribeToKey = useCallback(
    (listener: () => void) => subscribe(key, listener),
    [key],
  );
  const snapshot = useCallback(() => entries.get(key)?.reveal ?? null, [key]);
  return useSyncExternalStore(subscribeToKey, snapshot, snapshot);
}

export function useChatVisualsPublisher(
  key: string | null,
  owners: readonly ChatVisualOwner[],
  host: ChatVisualHost | null,
): void {
  useEffect(() => {
    if (key !== null && host !== null)
      publishChatVisuals(key, { owners, host });
  }, [key, owners, host]);
}

export function collectChatVisualOwners(
  messages: readonly RemoteControlChatMessage[],
): ChatVisualOwner[] {
  const owners: ChatVisualOwner[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.kind !== 'tool_result') continue;
      const owner = readChatToolResultVisual(part.data, message.messageId);
      if (!owner || seen.has(owner.toolUseId)) continue;
      seen.add(owner.toolUseId);
      owners.push(owner);
    }
  }
  return owners;
}
