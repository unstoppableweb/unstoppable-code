import { randomUUID } from 'node:crypto';
import {
  liveSharePreviewScopeGrant,
  liveSharePreviewScopeKey,
} from '@canopy/protocol/live-share';
import type { PreviewTunnels } from '../remote-control/client/web-preview/preview-proxy';

/*
 * A viewer's followed browser (CAN-10565, docs/live-share.md): the owner's
 * browser page, loaded on this computer in a tab of its own. Each open share
 * gets Remote Control's preview proxy and an in-memory preview partition
 * of its own, made on first use:
 *
 * - external pages load directly from this computer;
 * - the owner's dev servers load through the share's tunnel streams, which
 *   the owner's computer dials only for pages its owner shows now;
 * - the partition starts with no cookies, storage or cache, so a page never
 *   runs as this person's own accounts, and nothing it sets outlives the
 *   view: closing the view, or losing access, closes the proxy and refuses
 *   every request in the partition, for good.
 *
 * Tabs live in the browser's preview scope under `liveSharePreviewKey`, so
 * agents never see them and nothing about them is saved.
 */

/**
 * Shares whose pages one app run may follow: each share keeps one partition
 * name for the run, emptied when its view closes, since Electron never frees
 * a partition.
 */
export const LIVE_SHARE_MAX_FOLLOWED_PARTITIONS = 16;

/** The preview-scope key of a share's followed tabs. */
export const liveSharePreviewKey = liveSharePreviewScopeKey;

/** The grant a preview-scope key names, or null for a paired computer's. */
export const liveSharePreviewGrant = liveSharePreviewScopeGrant;

/** A share's preview proxy, as the followed browser drives it. */
export interface FollowedProxy {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
  setTunnels(tunnels: PreviewTunnels | null): void;
  close(): Promise<void>;
}

/** A share's partition, as the followed browser drives it. */
export interface FollowedPartition {
  readonly name: string;
  /**
   * Refuses every request and empties the partition (cookies, storage,
   * cache), so a later view of the share starts as fresh as the first.
   */
  close(): Promise<void>;
}

export interface LiveShareFollowedBrowsersDeps {
  /** The open view's tunnel streams, or null while it has none. */
  tunnels(grantId: string): PreviewTunnels | null;
  /** Whether the share's view is open now. */
  isOpen(grantId: string): boolean;
  /** The owner's name, for the proxy's own pages. */
  ownerName(grantId: string): string;
  startProxy(hostName: () => string): Promise<FollowedProxy>;
  preparePartition(
    name: string,
    proxy: FollowedProxy,
  ): Promise<FollowedPartition>;
  /** Closes the share's followed tabs. */
  closeTabs(key: string): Promise<void>;
  log?: (message: string, fields: Record<string, number | string>) => void;
}

interface Followed {
  readonly proxy: FollowedProxy;
  readonly partition: FollowedPartition;
}

export class LiveShareFollowedBrowsers {
  private readonly entries = new Map<string, Promise<Followed>>();
  /** Each share's partition name for this run; reopening reuses it. */
  private readonly names = new Map<string, string>();
  /**
   * Each share's close still under way. A reopen waits for it, so the old
   * teardown never lands on the reused partition.
   */
  private readonly closing = new Map<string, Promise<void>>();

  constructor(private readonly deps: LiveShareFollowedBrowsersDeps) {}

  /** The share's partition, made on first use while its view is open. */
  partition(grantId: string): Promise<string> {
    if (!this.deps.isOpen(grantId))
      return Promise.reject(new Error("This share isn't open."));
    let entry = this.entries.get(grantId);
    if (!entry) {
      let name = this.names.get(grantId);
      if (name === undefined) {
        if (this.names.size >= LIVE_SHARE_MAX_FOLLOWED_PARTITIONS)
          return Promise.reject(
            new Error(
              "The app can't follow pages of more shares since it started. Restart the app to follow this one.",
            ),
          );
        name = `canopy-browser-live-share-${randomUUID()}`;
        this.names.set(grantId, name);
      }
      const closed = this.closing.get(grantId) ?? Promise.resolve();
      const reused = name;
      entry = closed.then(() => this.make(grantId, reused));
      this.entries.set(grantId, entry);
      entry.catch(() => {
        if (this.entries.get(grantId) === entry) this.entries.delete(grantId);
      });
    }
    return entry.then((followed) => followed.partition.name);
  }

  /** The view's tunnel opened or went: new streams go where it now goes. */
  tunnelsChanged(grantId: string): void {
    void this.entries
      .get(grantId)
      ?.then((followed) =>
        followed.proxy.setTunnels(this.deps.tunnels(grantId)),
      )
      .catch(() => undefined);
  }

  /** The view closed or lost access: its tabs, proxy and partition go. */
  close(grantId: string): Promise<void> {
    const entry = this.entries.get(grantId);
    this.entries.delete(grantId);
    const earlier = this.closing.get(grantId) ?? Promise.resolve();
    const done = earlier.then(async () => {
      await this.deps
        .closeTabs(liveSharePreviewKey(grantId))
        .catch(() => undefined);
      if (!entry) return;
      const followed = await entry.catch(() => null);
      if (!followed) return;
      await Promise.allSettled([
        followed.proxy.close(),
        followed.partition.close(),
      ]);
    });
    this.closing.set(grantId, done);
    void done.finally(() => {
      if (this.closing.get(grantId) === done) this.closing.delete(grantId);
    });
    return done;
  }

  private async make(grantId: string, name: string): Promise<Followed> {
    const proxy = await this.deps.startProxy(
      () => `${this.deps.ownerName(grantId)}'s computer`,
    );
    try {
      proxy.setTunnels(this.deps.tunnels(grantId));
      const partition = await this.deps.preparePartition(name, proxy);
      return { proxy, partition };
    } catch (error) {
      await proxy.close();
      throw error;
    }
  }
}

let instance: LiveShareFollowedBrowsers | null = null;

export function setLiveShareFollowedBrowsers(
  next: LiveShareFollowedBrowsers | null,
): void {
  instance = next;
}

export function getLiveShareFollowedBrowsers(): LiveShareFollowedBrowsers | null {
  return instance;
}
