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

/*
 * Whether this computer hosts live shares, and the host transport on the
 * relay while it does (CAN-10120). It hosts while the owner's
 * `canopy-live-share` is on (D27) and core-daemon's host list has a share
 * with at least one person on it. Turning the flag off stops advertising
 * live share and ends every open viewer session; nobody new is admitted,
 * because the host transport refuses every viewer while not hosting.
 * Turning it on reads the list again, and a failed read is retried.
 */

const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

export interface LiveShareHostingOptions {
  readonly flagEnabled: () => boolean;
  /**
   * The signed-in account: only its shares are hosted, and none while no
   * one is signed in. Required, so the filter can't fail open by omission.
   */
  readonly ownerAccountId: () => string | null | undefined;
  /** The host list; core-daemon's by default. */
  readonly listShares?: () => Promise<LiveShareHostShare[]>;
  /** Asks Remote Control to start, stop or re-announce its relay. */
  readonly reconcileRelay: () => void;
  readonly onPresenceChange: () => void;
  /** After each list read that succeeded. */
  readonly onRefreshed?: () => void;
  /** A viewer reached this computer or was refused (CAN-10738). */
  readonly onViewerSeen?: () => void;
  /** The shared entry's own name, for viewers that ask (CAN-10561). */
  readonly entryName?: (
    scope: LiveShareHostScope,
  ) => Promise<string | undefined>;
  /**
   * The shared entry's folders (real paths) its scripts run in, for the
   * dev-server tunnel (CAN-10565). Without it no tunnel is served.
   */
  readonly entryRoots?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly string[]>;
  /** The share's accepted people, for viewers that ask (CAN-10562). */
  readonly people?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly LiveShareHelloPerson[]>;
  readonly log?: (message: string, details?: unknown) => void;
}

export class LiveShareHosting implements RemoteLiveShareHosting {
  /** The dev servers each shared entry's owner shows now (CAN-10565). */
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

  /** Dials viewers' streams to the shared entries' dev servers (CAN-10565). */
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

  /**
   * Grants of the signed-in account's shares, while the flag is on. Built
   * once per list, flag and account, since every viewer request asks.
   */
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

  /**
   * Reloads the host list, then has the relay follow it. One read at a
   * time: a refresh asked for while one runs follows it, so an older list
   * never replaces a newer one.
   */
  refresh(): Promise<void> {
    if (this.running) {
      // Settles after a run that started after this call, so the caller's
      // change is in the list it waits for.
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
      // Keep the last list: core still admits every request on its own, so
      // a daemon restart doesn't drop viewers. Try again later while the
      // owner's flag is on.
      this.options.log?.('Live share host list unavailable', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      if (this.options.flagEnabled()) {
        this.retry = setTimeout(() => void this.refresh(), this.retryDelayMs);
        this.retry.unref?.();
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
      }
    }
    // A person gone from the list was removed; their sessions end now.
    const after = new Set(this.shares.flatMap((share) => share.viewerIds));
    for (const grantId of before)
      if (!after.has(grantId)) this.endGrant(grantId);
    this.pause();
    this.options.reconcileRelay();
    if (listed) this.options.onRefreshed?.();
  }

  /** The flag changed: off stops at once; on reads the list again. */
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

  /** Ends one grant's sessions at once (owner revoke). */
  endGrant(grantId: string): void {
    this.transport?.endGrant(grantId, 'removed');
  }

  viewingNow(shareId: string): readonly string[] {
    return this.transport?.viewingNow(shareId) ?? [];
  }

  /**
   * The signed-in account's shared entries someone views now (CAN-10565):
   * the ones whose layout the owner's window publishes.
   */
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

  /**
   * The signed-in account's shares with someone on them, while the flag is
   * on (CAN-10740): the ones whose presence and activity the owner hears of.
   */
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

  /** Grants following the owner's view now (CAN-10565). */
  followingNow(shareId: string): readonly string[] {
    return this.transport?.followingNow(shareId) ?? [];
  }

  /**
   * Sessions of grants not hosted now (flag off, or another account signed
   * in) end as unavailable, not removed, so their viewers come back when
   * hosting does. Hosted grants are untouched.
   */
  private pause(): void {
    this.transport?.endAllGrants('unavailable', this.hostedGrants());
  }
}
