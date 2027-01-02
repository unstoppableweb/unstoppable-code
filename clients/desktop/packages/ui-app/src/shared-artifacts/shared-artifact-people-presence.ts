import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { SharedArtifactPeopleClient } from '@canopy/app-core';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import type { ShareActionState } from '@canopy/ui-shared/components';
import { shareAccessButtonState } from '../sharing/share-panel/share-access';
import { sharedArtifactAccess } from './shared-artifact-access';
import { useSharedArtifactsHost } from './shared-artifacts-host';

const FRESH_MS = 60_000;

interface Entry {
  readonly hasPeople: boolean;
  readonly at: number;
}

interface Cache {
  readonly entries: Map<string, Entry>;
  readonly reading: Set<string>;
  readonly listeners: Map<string, Set<() => void>>;
}

const caches = new WeakMap<SharedArtifactPeopleClient, Cache>();

function cacheFor(client: SharedArtifactPeopleClient): Cache {
  let cache = caches.get(client);
  if (cache === undefined) {
    cache = { entries: new Map(), reading: new Set(), listeners: new Map() };
    caches.set(client, cache);
  }
  return cache;
}

function write(cache: Cache, artifactId: string, hasPeople: boolean): void {
  const before = cache.entries.get(artifactId)?.hasPeople;
  cache.entries.set(artifactId, { hasPeople, at: Date.now() });
  if (before === hasPeople) return;
  for (const listener of Array.from(cache.listeners.get(artifactId) ?? []))
    listener();
}

export function noteSharedArtifactPeople(
  client: SharedArtifactPeopleClient,
  artifactId: string,
  count: number,
): void {
  write(cacheFor(client), artifactId, count > 0);
}

export function sharedArtifactPeopleTarget(
  artifact: AnySharedArtifact | null,
): string | null {
  if (artifact === null || !artifact.permissions.canChangeAudience) return null;
  return sharedArtifactAccess(artifact).kind === 'private' ? artifact.id : null;
}

const NO_SUBSCRIPTION = (): (() => void) => (): void => undefined;
const NO_PEOPLE = (): boolean => false;

export function useSharedArtifactHasPeople(
  artifactId: string | null,
  peopleClient?: SharedArtifactPeopleClient | null,
): boolean {
  const fromContext = useSharedArtifactsHost()?.client?.people ?? null;
  const client = peopleClient === undefined ? fromContext : peopleClient;
  const cache = client === null ? null : cacheFor(client);
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (cache === null || artifactId === null) return (): void => undefined;
      const listeners =
        cache.listeners.get(artifactId) ?? new Set<() => void>();
      cache.listeners.set(artifactId, listeners);
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
        if (listeners.size === 0) cache.listeners.delete(artifactId);
      };
    },
    [artifactId, cache],
  );
  const snapshot = useCallback(
    (): boolean =>
      cache !== null &&
      artifactId !== null &&
      cache.entries.get(artifactId)?.hasPeople === true,
    [artifactId, cache],
  );
  const live = cache !== null && artifactId !== null;
  const hasPeople = useSyncExternalStore(
    live ? subscribe : NO_SUBSCRIPTION,
    live ? snapshot : NO_PEOPLE,
    live ? snapshot : NO_PEOPLE,
  );
  useEffect(() => {
    if (client === null || cache === null || artifactId === null) return;
    const entry = cache.entries.get(artifactId);
    if (entry !== undefined && Date.now() - entry.at < FRESH_MS) return;
    if (cache.reading.has(artifactId)) return;
    cache.reading.add(artifactId);
    client.list(artifactId).then(
      (answer) => {
        cache.reading.delete(artifactId);
        write(cache, artifactId, answer.people.length > 0);
      },
      () => {
        cache.reading.delete(artifactId);
      },
    );
  }, [artifactId, cache, client]);
  return hasPeople;
}

export function useSharedArtifactShareState(
  artifact: AnySharedArtifact | null,
  peopleClient?: SharedArtifactPeopleClient | null,
): ShareActionState {
  const withPeople = useSharedArtifactHasPeople(
    sharedArtifactPeopleTarget(artifact),
    peopleClient,
  );
  return useMemo(
    () =>
      shareAccessButtonState(sharedArtifactAccess(artifact), { withPeople }),
    [artifact, withPeople],
  );
}
