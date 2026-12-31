import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import type { ShareActionState } from '@canopy/ui-shared/components';
import {
  shareAccessButtonState,
  type ShareAccess,
} from '../sharing/share-panel/share-access';
import { sharedArtifactAccess } from './shared-artifact-access';
import {
  sharedArtifactPeopleTarget,
  useSharedArtifactHasPeople,
} from './shared-artifact-people-presence';
import { useSharedArtifactsHost } from './shared-artifacts-host';

const FRESH_MS = 60_000;

export const MAX_SOURCE_ACCESS_ENTRIES = 256;

const FRAME_FALLBACK_MS = 100;

type Entry =
  | {
      readonly status: 'loading';
      readonly at: number;
      readonly last: ShareAccess | undefined;
    }
  | {
      readonly status: 'ready';
      readonly access: ShareAccess;
      readonly at: number;
    }
  | { readonly status: 'failed'; readonly at: number };

interface Cache {
  readonly entries: Map<string, Entry>;
  readonly versions: Map<string, number>;
  readonly listeners: Map<string, Set<() => void>>;
  readonly idle: Set<string>;
  readonly changed: Set<string>;
  readonly peopleTargets: Map<string, string | null>;
  cancelNotify: (() => void) | null;
}

const caches = new WeakMap<SharedArtifactsClient, Cache>();

function cacheFor(client: SharedArtifactsClient): Cache {
  let cache = caches.get(client);
  if (cache === undefined) {
    cache = {
      entries: new Map(),
      versions: new Map(),
      listeners: new Map(),
      idle: new Set(),
      changed: new Set(),
      peopleTargets: new Map(),
      cancelNotify: null,
    };
    caches.set(client, cache);
  }
  return cache;
}

export function sharedArtifactSourceKey(source: SharedArtifactSource): string {
  if (source.type === 'chatVisual')
    return JSON.stringify([
      source.type,
      source.projectId,
      source.worktreeId,
      source.chatId,
      source.messageId,
      source.toolUseId,
    ]);
  return JSON.stringify([
    source.type,
    source.projectId,
    source.worktreeId,
    source.fileRootLocalId ?? source.repoId ?? null,
    source.relativePath,
  ]);
}

function shownAccess(entry: Entry | undefined): ShareAccess | undefined {
  if (entry === undefined) return undefined;
  if (entry.status === 'ready') return entry.access;
  if (entry.status === 'loading') return entry.last;
  return undefined;
}

function markIdle(cache: Cache, key: string): void {
  const entry = cache.entries.get(key);
  if (
    entry === undefined ||
    entry.status === 'loading' ||
    cache.listeners.has(key)
  )
    cache.idle.delete(key);
  else cache.idle.add(key);
}

function prune(cache: Cache): void {
  for (const key of cache.entries.keys()) {
    if (cache.entries.size <= MAX_SOURCE_ACCESS_ENTRIES) return;
    if (cache.idle.size === 0) return;
    if (!cache.idle.has(key)) continue;
    cache.entries.delete(key);
    cache.versions.delete(key);
    cache.idle.delete(key);
    cache.peopleTargets.delete(key);
  }
}

function notify(cache: Cache): void {
  cache.cancelNotify?.();
  cache.cancelNotify = null;
  const changed = Array.from(cache.changed);
  cache.changed.clear();
  for (const key of changed)
    for (const listener of Array.from(cache.listeners.get(key) ?? []))
      listener();
}

function notifyNextFrame(cache: Cache): void {
  if (cache.cancelNotify !== null) return;
  const run = (): void => notify(cache);
  const timer = setTimeout(run, FRAME_FALLBACK_MS);
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    cache.cancelNotify = (): void => clearTimeout(timer);
    return;
  }
  const frame = globalThis.requestAnimationFrame(run);
  cache.cancelNotify = (): void => {
    clearTimeout(timer);
    globalThis.cancelAnimationFrame(frame);
  };
}

function write(
  cache: Cache,
  key: string,
  entry: Entry,
  when: 'now' | 'next-frame',
): void {
  const shownBefore = shownAccess(cache.entries.get(key));
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  cache.versions.set(key, (cache.versions.get(key) ?? 0) + 1);
  markIdle(cache, key);
  if (cache.entries.size > MAX_SOURCE_ACCESS_ENTRIES) prune(cache);
  if (shownAccess(entry) !== shownBefore) cache.changed.add(key);
  if (when === 'now') notify(cache);
  else if (cache.changed.size > 0) notifyNextFrame(cache);
}

export function publishSharedArtifactSourceAccess(
  client: SharedArtifactsClient,
  source: SharedArtifactSource,
  artifact: SharedArtifact | null,
): void {
  const cache = cacheFor(client);
  const key = sharedArtifactSourceKey(source);
  cache.peopleTargets.set(key, sharedArtifactPeopleTarget(artifact));
  write(
    cache,
    key,
    {
      status: 'ready',
      access: sharedArtifactAccess(artifact),
      at: Date.now(),
    },
    'now',
  );
}

function needsRead(entry: Entry | undefined, now: number): boolean {
  if (entry === undefined) return true;
  if (entry.status === 'loading') return false;
  return now - entry.at >= FRESH_MS;
}

function read(
  client: SharedArtifactsClient,
  cache: Cache,
  key: string,
  source: SharedArtifactSource,
): void {
  if (client.findBySource === undefined) return;
  const last = shownAccess(cache.entries.get(key));
  write(cache, key, { status: 'loading', at: Date.now(), last }, 'next-frame');
  const version = cache.versions.get(key);
  client.findBySource(source).then(
    (artifact) => {
      if (cache.versions.get(key) !== version) return;
      cache.peopleTargets.set(key, sharedArtifactPeopleTarget(artifact));
      write(
        cache,
        key,
        {
          status: 'ready',
          access: sharedArtifactAccess(artifact),
          at: Date.now(),
        },
        'next-frame',
      );
    },
    () => {
      if (cache.versions.get(key) !== version) return;
      write(
        cache,
        key,
        last === undefined
          ? { status: 'failed', at: Date.now() }
          : { status: 'ready', access: last, at: Date.now() },
        'next-frame',
      );
    },
  );
}

function useLookupClient(): SharedArtifactsClient | null {
  const host = useSharedArtifactsHost();
  if (
    host === null ||
    !host.capabilities.create ||
    host.client?.findBySource === undefined
  )
    return null;
  return host.client;
}

const NO_ENTRY = (): undefined => undefined;
const NO_SUBSCRIPTION = (): (() => void) => (): void => undefined;

export function useSharedArtifactSourceAccess(
  source: SharedArtifactSource | null,
  active = true,
): ShareAccess | undefined {
  const client = useLookupClient();
  const key = source === null ? null : sharedArtifactSourceKey(source);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const cache = client === null ? null : cacheFor(client);

  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (cache === null || key === null) return (): void => undefined;
      const listeners = cache.listeners.get(key) ?? new Set<() => void>();
      cache.listeners.set(key, listeners);
      listeners.add(listener);
      cache.idle.delete(key);
      return (): void => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        cache.listeners.delete(key);
        markIdle(cache, key);
      };
    },
    [cache, key],
  );
  const snapshot = useCallback(
    (): ShareAccess | undefined =>
      cache === null || key === null
        ? undefined
        : shownAccess(cache.entries.get(key)),
    [cache, key],
  );
  const access = useSyncExternalStore(
    cache === null ? NO_SUBSCRIPTION : subscribe,
    cache === null ? NO_ENTRY : snapshot,
    cache === null ? NO_ENTRY : snapshot,
  );

  useEffect(() => {
    const current = sourceRef.current;
    if (!active || client === null || cache === null || key === null) return;
    if (current === null) return;
    if (!needsRead(cache.entries.get(key), Date.now())) return;
    read(client, cache, key, current);
  }, [active, cache, client, key]);

  return access;
}

export function useSharedArtifactSourceShareState(
  source: SharedArtifactSource | null,
  active = true,
): ShareActionState | undefined {
  const access = useSharedArtifactSourceAccess(source, active);
  const client = useLookupClient();
  const key = source === null ? null : sharedArtifactSourceKey(source);
  const peopleTarget =
    active && access?.kind === 'private' && client !== null && key !== null
      ? (cacheFor(client).peopleTargets.get(key) ?? null)
      : null;
  const withPeople = useSharedArtifactHasPeople(
    peopleTarget,
    client?.people ?? null,
  );
  return useMemo(
    () =>
      access === undefined
        ? undefined
        : shareAccessButtonState(access, { withPeople }),
    [access, withPeople],
  );
}
