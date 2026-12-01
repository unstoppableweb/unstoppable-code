import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import type { ShareActionState } from '@canopy/ui-shared/components';
import {
  shareAccessButtonState,
  type ShareAccess,
} from '../sharing/share-panel/share-access';
import { sharedArtifactAccess } from './shared-artifact-access';
import { useSharedArtifactsHost } from './shared-artifacts-host';

/**
 * Who can open what a source published (CAN-8230), for the Share buttons and
 * chat cards that show it before anyone opens the panel. Each host client
 * keeps its own entries, so a signed-out or switched account never reads
 * another's. A share made in the panel updates every button on the source
 * at once; a share changed elsewhere (the Artifacts gallery) shows on the
 * next mount once its entry is older than a minute.
 *
 * A read of a stale entry keeps showing the access it last knew until the
 * answer comes (CAN-8241), so a remounted button or card never blinks to
 * the plain glyph. Each client keeps at most `MAX_ENTRIES` sources; the
 * least recently written ones nothing shows are dropped first.
 */

/** How long a looked-up access is reused before a new mount reads it again. */
const FRESH_MS = 60_000;

/** The most sources one client remembers. */
export const MAX_SOURCE_ACCESS_ENTRIES = 256;

type Entry =
  | {
      readonly status: 'loading';
      readonly at: number;
      /** What the source showed before this read, kept on screen meanwhile. */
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
  /** Bumped on every write, so a slower read never overwrites a newer one. */
  readonly versions: Map<string, number>;
  readonly listeners: Map<string, Set<() => void>>;
}

const caches = new WeakMap<SharedArtifactsClient, Cache>();

function cacheFor(client: SharedArtifactsClient): Cache {
  let cache = caches.get(client);
  if (cache === undefined) {
    cache = { entries: new Map(), versions: new Map(), listeners: new Map() };
    caches.set(client, cache);
  }
  return cache;
}

/** A stable key for a source: its fields in a fixed order. */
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

/** The access an entry shows, if any. */
function shownAccess(entry: Entry | undefined): ShareAccess | undefined {
  if (entry === undefined) return undefined;
  if (entry.status === 'ready') return entry.access;
  if (entry.status === 'loading') return entry.last;
  return undefined;
}

/**
 * Drops the oldest entries past the cap. An entry something shows or is
 * still reading stays, so the cache can briefly exceed it.
 */
function prune(cache: Cache): void {
  if (cache.entries.size <= MAX_SOURCE_ACCESS_ENTRIES) return;
  for (const [key, entry] of Array.from(cache.entries)) {
    if (cache.entries.size <= MAX_SOURCE_ACCESS_ENTRIES) return;
    if (entry.status === 'loading' || cache.listeners.has(key)) continue;
    cache.entries.delete(key);
    cache.versions.delete(key);
  }
}

function write(cache: Cache, key: string, entry: Entry): void {
  // Re-inserted, so the map's order is the order entries were last written.
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  cache.versions.set(key, (cache.versions.get(key) ?? 0) + 1);
  prune(cache);
  for (const listener of Array.from(cache.listeners.get(key) ?? [])) listener();
}

/**
 * Records what the panel just did to a source's artifact: the artifact it
 * returned, or null once sharing stopped. Every button on the source
 * updates.
 */
export function publishSharedArtifactSourceAccess(
  client: SharedArtifactsClient,
  source: SharedArtifactSource,
  artifact: SharedArtifact | null,
): void {
  write(cacheFor(client), sharedArtifactSourceKey(source), {
    status: 'ready',
    access: sharedArtifactAccess(artifact),
    at: Date.now(),
  });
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
  write(cache, key, { status: 'loading', at: Date.now(), last });
  const version = cache.versions.get(key);
  client.findBySource(source).then(
    (artifact) => {
      if (cache.versions.get(key) !== version) return;
      write(cache, key, {
        status: 'ready',
        access: sharedArtifactAccess(artifact),
        at: Date.now(),
      });
    },
    () => {
      if (cache.versions.get(key) !== version) return;
      // A stale answer beats none: keep showing it while the read failed.
      write(
        cache,
        key,
        last === undefined
          ? { status: 'failed', at: Date.now() }
          : { status: 'ready', access: last, at: Date.now() },
      );
    },
  );
}

/**
 * The client that may look sources up: a host that can create artifacts, so
 * its source index exists. Null elsewhere, which reads as "unknown" and
 * keeps the plain Share glyph.
 */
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

/**
 * A source's access, or undefined while it is unknown (a first read, a
 * failed one with nothing earlier to show, or no lookup on this host). A
 * stale entry being read again shows what it last knew. Reads only while
 * `active`: a chat card off screen asks nothing.
 */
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
      return (): void => {
        listeners.delete(listener);
        if (listeners.size === 0) cache.listeners.delete(key);
      };
    },
    [cache, key],
  );
  const snapshot = useCallback(
    (): Entry | undefined =>
      cache === null || key === null ? undefined : cache.entries.get(key),
    [cache, key],
  );
  const entry = useSyncExternalStore(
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

  return shownAccess(entry);
}

/** The Share button's glyph and tooltip for a source, when known. */
export function useSharedArtifactSourceShareState(
  source: SharedArtifactSource | null,
  active = true,
): ShareActionState | undefined {
  const access = useSharedArtifactSourceAccess(source, active);
  return access === undefined ? undefined : shareAccessButtonState(access);
}
