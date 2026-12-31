import { useEffect, useState } from 'react';
import type {
  SharedArtifactPosterImage,
  SharedArtifactsClient,
} from '@canopy/app-core';

/**
 * Gallery posters (CAN-8231). Tiles read their artifact's poster through the
 * host client's `readPoster`, at most a few at a time: the poster route
 * shares the content route's per-viewer read slots (4 at once), and a page
 * holds up to 50 tiles. Each image becomes a blob URL kept for the gallery's
 * life, so switching tabs or layouts doesn't read it again; unused URLs past
 * a bound, and every URL when the gallery unmounts, are revoked.
 */

export type ReadArtifactPoster = NonNullable<
  SharedArtifactsClient['readPoster']
>;

/** Reads in flight at once, under the poster route's 4 per viewer. */
export const MAX_CONCURRENT_POSTER_READS = 3;
/** Unused blob URLs kept before the oldest is revoked. */
export const MAX_UNUSED_POSTER_URLS = 48;

interface PosterEntry {
  /** Null until loaded, and for good when the read failed. */
  url: string | null;
  readonly loaded: Promise<string | null>;
  refs: number;
}

export interface ArtifactPosterLease {
  /** The poster's blob URL, or null when it could not be read. */
  readonly url: Promise<string | null>;
  /** Ends this tile's use; the URL may be revoked after it. */
  release(): void;
}

export class ArtifactPosterCache {
  private readonly entries = new Map<string, PosterEntry>();
  private readonly waiting: (() => void)[] = [];
  private active = 0;
  private disposed = false;
  private controller = new AbortController();

  public constructor(
    private readonly read: ReadArtifactPoster,
    private readonly createUrl: (
      image: SharedArtifactPosterImage,
    ) => string = posterBlobUrl,
    private readonly revokeUrl: (url: string) => void = (url): void =>
      URL.revokeObjectURL(url),
  ) {}

  /**
   * The poster of `artifactId` whose revision describes it with `sha256`.
   * The hash keys the cache, so a new revision's poster is read afresh.
   */
  public acquire(artifactId: string, sha256: string): ArtifactPosterLease {
    this.disposed = false;
    const key = `${artifactId}:${sha256}`;
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = this.load(key, artifactId);
    } else {
      // Most recently used last, so eviction takes the oldest unused.
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    entry.refs += 1;
    const held = entry;
    let released = false;
    return {
      url: held.loaded,
      release: (): void => {
        if (released) return;
        released = true;
        held.refs -= 1;
        this.evictUnused();
      },
    };
  }

  /** Revokes every URL and abandons reads in flight. */
  public dispose(): void {
    this.disposed = true;
    this.controller.abort();
    this.controller = new AbortController();
    for (const entry of this.entries.values())
      if (entry.url !== null) this.revokeUrl(entry.url);
    this.entries.clear();
  }

  private load(key: string, artifactId: string): PosterEntry {
    const { signal } = this.controller;
    const entry: PosterEntry = {
      url: null,
      refs: 0,
      loaded: this.slot()
        .then(async (done) => {
          try {
            // A tile that scrolled away or unmounted while this read waited
            // released it: give the slot to a tile still showing.
            if (entry.refs === 0) {
              if (this.entries.get(key) === entry) this.entries.delete(key);
              return null;
            }
            const image = await this.read(artifactId, signal);
            // A gallery that unmounted meanwhile keeps no URL.
            if (this.disposed || this.entries.get(key) !== entry) return null;
            entry.url = this.createUrl(image);
            return entry.url;
          } finally {
            done();
          }
        })
        .catch(() => {
          // A failed read keeps the placeholder; a later mount reads again.
          if (this.entries.get(key) === entry) this.entries.delete(key);
          return null;
        }),
    };
    this.entries.set(key, entry);
    return entry;
  }

  /** Waits for a free read slot; the returned function frees it. */
  private slot(): Promise<() => void> {
    const take = (): (() => void) => {
      this.active += 1;
      let freed = false;
      return (): void => {
        if (freed) return;
        freed = true;
        this.active -= 1;
        this.waiting.shift()?.();
      };
    };
    if (this.active < MAX_CONCURRENT_POSTER_READS)
      return Promise.resolve(take());
    return new Promise((resolve) => {
      this.waiting.push(() => resolve(take()));
    });
  }

  private evictUnused(): void {
    let unused = 0;
    for (const entry of this.entries.values()) if (entry.refs === 0) unused++;
    for (const [key, entry] of this.entries) {
      if (unused <= MAX_UNUSED_POSTER_URLS) break;
      if (entry.refs > 0 || entry.url === null) continue;
      this.revokeUrl(entry.url);
      this.entries.delete(key);
      unused -= 1;
    }
  }
}

function posterBlobUrl(image: SharedArtifactPosterImage): string {
  return URL.createObjectURL(
    new Blob([new Uint8Array(image.bytes)], { type: image.mediaType }),
  );
}

/**
 * One poster cache for a gallery's client, disposed with the gallery, or
 * null when the host reads no posters (every tile keeps its placeholder).
 */
export function useArtifactPosters(
  client: SharedArtifactsClient,
): ArtifactPosterCache | null {
  const [cache, setCache] = useState<{
    readonly client: SharedArtifactsClient;
    readonly posters: ArtifactPosterCache | null;
  }>(() => ({ client, posters: posterCacheFor(client) }));
  const current =
    cache.client === client
      ? cache
      : { client, posters: posterCacheFor(client) };
  if (current !== cache) setCache(current);
  const { posters } = current;
  useEffect(() => (): void => posters?.dispose(), [posters]);
  return posters;
}

function posterCacheFor(
  client: SharedArtifactsClient,
): ArtifactPosterCache | null {
  if (client.readPoster === undefined) return null;
  return new ArtifactPosterCache((artifactId, signal) => {
    if (client.readPoster === undefined)
      return Promise.reject(new Error('This host reads no posters.'));
    return client.readPoster(artifactId, signal);
  });
}
