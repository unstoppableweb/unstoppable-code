import type {
  LiveShareHostScope,
  LiveShareHostShare,
} from '@canopy/protocol/canopy-core';
import type { LiveShareHelloPerson } from '@canopy/protocol/remote-control';
import { listLiveShareHostSharesInDaemon } from '../canopy-runtime/daemon-live-share-route';
import type { DeviceKeyPair } from '../remote-control/crypto/device-key';
import { LiveShareHostTransport } from '../remote-control/live-share/host-transport';
import type { RemoteLiveShareHosting } from '../remote-control/remote-control-service';
import type { RemoteRelay } from '../remote-control/transport/relay-client';
import { LIVE_SHARE_HOST_CORE } from './host-core';
import {
  createLiveShareTunnelOpen,
  LiveShareShownDevServers,
} from './dev-servers';
import { secretSafeLiveShareValue } from './secret-safe';

const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

export interface LiveShareHostingOptions {
  readonly flagEnabled: () => boolean;
  readonly ownerAccountId: () => string | null | undefined;
  readonly listShares?: () => Promise<LiveShareHostShare[]>;
  readonly reconcileRelay: () => void;
  readonly onPresenceChange: () => void;
  readonly onRefreshed?: () => void;
  readonly onViewerSeen?: () => void;
  readonly entryName?: (
    scope: LiveShareHostScope,
  ) => Promise<string | undefined>;
  readonly entryRoots?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly string[]>;
  readonly people?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly LiveShareHelloPerson[]>;
  readonly log?: (message: string, details?: unknown) => void;
}

export class LiveShareHosting implements RemoteLiveShareHosting {
  readonly shownDevServers = new LiveShareShownDevServers();
  private shares: readonly LiveShareHostShare[] = [];
  private transport: LiveShareHostTransport | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = RETRY_FIRST_MS;
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;
  private hostedMemo: {
    shares: readonly LiveShareHostShare[];
    flag: boolean;
    owner: string | null | undefined;
    grants: ReadonlySet<string>;
  } | null = null;

  private readonly tunnelOpen:
    | ReturnType<typeof createLiveShareTunnelOpen>
    | undefined;

  constructor(private readonly options: LiveShareHostingOptions) {
    const { entryRoots, log } = options;
    this.tunnelOpen =
      entryRoots === undefined
        ? undefined
        : createLiveShareTunnelOpen({
            admit: (viewer) => LIVE_SHARE_HOST_CORE.admit(viewer),
            shown: this.shownDevServers,
            entryRoots,
            active: (grantId): boolean => this.hostedGrants().has(grantId),
            ...(log && { log }),
          });
  }

  hosting(): boolean {
    return this.hostedGrants().size > 0;
  }

  private hostedGrants(): ReadonlySet<string> {
    const flag = this.options.flagEnabled();
    const current = this.options.ownerAccountId();
    if (
      this.hostedMemo !== null &&
      this.hostedMemo.shares === this.shares &&
      this.hostedMemo.flag === flag &&
      this.hostedMemo.owner === current
    )
      return this.hostedMemo.grants;
    const grants = this.computeHostedGrants(flag, current);
    this.hostedMemo = { shares: this.shares, flag, owner: current, grants };
    return grants;
  }

  private computeHostedGrants(
    flag: boolean,
    current: string | null | undefined,
  ): ReadonlySet<string> {
    if (!flag || current == null) return new Set();
    return new Set(
      this.shares
        .filter((share) => share.ownerAccountId === current)
        .flatMap((share) => share.viewerIds),
    );
  }

  attach(relay: RemoteRelay, identity: () => DeviceKeyPair): () => void {
    const transport = new LiveShareHostTransport({
      relay,
      identity,
      active: (grantId): boolean => this.hostedGrants().has(grantId),
      core: LIVE_SHARE_HOST_CORE,
      secretSafe: secretSafeLiveShareValue,
      onPresenceChange: this.options.onPresenceChange,
      ...(this.options.onViewerSeen && {
        onViewerSeen: this.options.onViewerSeen,
      }),
      ...(this.options.entryName && { entryName: this.options.entryName }),
      ...(this.tunnelOpen && { tunnelOpen: this.tunnelOpen }),
      ...(this.options.people && { people: this.options.people }),
      ...(this.options.log && { log: this.options.log }),
    });
    this.transport = transport;
    return (): void => {
      transport.dispose();
      if (this.transport === transport) this.transport = null;
    };
  }

  refresh(): Promise<void> {
    if (this.running) {
      const next = (): Promise<void> => {
        this.queued = null;
        return this.refresh();
      };
      this.queued ??= this.running.then(next, next);
      return this.queued;
    }
    this.running = this.load().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async load(): Promise<void> {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const before = new Set(this.shares.flatMap((share) => share.viewerIds));
    let listed = false;
    try {
      this.shares = await (
        this.options.listShares ?? listLiveShareHostSharesInDaemon
      )();
      this.retryDelayMs = RETRY_FIRST_MS;
      listed = true;
    } catch (error) {
      this.options.log?.('Live share host list unavailable', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      if (this.options.flagEnabled()) {
        this.retry = setTimeout(() => void this.refresh(), this.retryDelayMs);
        this.retry.unref?.();
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
      }
    }
    const after = new Set(this.shares.flatMap((share) => share.viewerIds));
    for (const grantId of before)
      if (!after.has(grantId)) this.endGrant(grantId);
    this.pause();
    this.options.reconcileRelay();
    if (listed) this.options.onRefreshed?.();
  }

  flagChanged(): void {
    if (this.options.flagEnabled()) {
      void this.refresh();
      return;
    }
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.pause();
    this.options.reconcileRelay();
  }

  endGrant(grantId: string): void {
    this.transport?.endGrant(grantId, 'removed');
  }

  viewingNow(shareId: string): readonly string[] {
    return this.transport?.viewingNow(shareId) ?? [];
  }

  layoutWanted(): { projectId: string; entryId: string }[] {
    if (!this.options.flagEnabled()) return [];
    const current = this.options.ownerAccountId();
    if (current == null) return [];
    return this.shares
      .filter(
        (share) =>
          share.ownerAccountId === current &&
          this.viewingNow(share.shareId).length > 0,
      )
      .map((share) => ({ projectId: share.projectId, entryId: share.entryId }));
  }

  hostedShares(): Pick<
    LiveShareHostShare,
    'shareId' | 'kind' | 'projectId' | 'entryId' | 'title'
  >[] {
    if (!this.options.flagEnabled()) return [];
    const current = this.options.ownerAccountId();
    if (current == null) return [];
    return this.shares
      .filter(
        (share) =>
          share.ownerAccountId === current && share.viewerIds.length > 0,
      )
      .map(({ shareId, kind, projectId, entryId, title }) => ({
        shareId,
        kind,
        projectId,
        entryId,
        title,
      }));
  }

  followingNow(shareId: string): readonly string[] {
    return this.transport?.followingNow(shareId) ?? [];
  }

  private pause(): void {
    this.transport?.endAllGrants('unavailable', this.hostedGrants());
  }
}
