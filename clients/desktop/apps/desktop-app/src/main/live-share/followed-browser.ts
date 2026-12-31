import { randomUUID } from 'node:crypto';
import {
  liveSharePreviewScopeGrant,
  liveSharePreviewScopeKey,
} from '@canopy/protocol/live-share';
import type { PreviewTunnels } from '../remote-control/client/web-preview/preview-proxy';

export const LIVE_SHARE_MAX_FOLLOWED_PARTITIONS = 16;

export const liveSharePreviewKey = liveSharePreviewScopeKey;

export const liveSharePreviewGrant = liveSharePreviewScopeGrant;

export interface FollowedProxy {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
  setTunnels(tunnels: PreviewTunnels | null): void;
  close(): Promise<void>;
}

export interface FollowedPartition {
  readonly name: string;
  close(): Promise<void>;
}

export interface LiveShareFollowedBrowsersDeps {
  tunnels(grantId: string): PreviewTunnels | null;
  isOpen(grantId: string): boolean;
  ownerName(grantId: string): string;
  startProxy(hostName: () => string): Promise<FollowedProxy>;
  preparePartition(
    name: string,
    proxy: FollowedProxy,
  ): Promise<FollowedPartition>;
  closeTabs(key: string): Promise<void>;
}

interface Followed {
  readonly proxy: FollowedProxy;
  readonly partition: FollowedPartition;
}

export class LiveShareFollowedBrowsers {
  private readonly entries = new Map<string, Promise<Followed>>();
  private readonly names = new Map<string, string>();
  private readonly closing = new Map<string, Promise<void>>();

  constructor(private readonly deps: LiveShareFollowedBrowsersDeps) {}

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

  tunnelsChanged(grantId: string): void {
    void this.entries
      .get(grantId)
      ?.then((followed) =>
        followed.proxy.setTunnels(this.deps.tunnels(grantId)),
      )
      .catch(() => undefined);
  }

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
