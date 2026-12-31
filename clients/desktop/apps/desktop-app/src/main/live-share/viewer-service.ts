import type {
  DeviceRelayDeviceInfo,
  DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
  LIVE_SHARE_ERROR_CODES,
  LIVE_SHARE_MAX_VIEWERS,
  LiveShareRangeReadResultSchema,
  type LiveShareRangeReadResult,
  type LiveShareSharedWithMe,
} from '@canopy/protocol/canopy-core';
import type {
  LiveShareKeyedPerson,
  LiveShareMediaOpenResult,
  LiveShareSharedWithMeRow,
  LiveShareViewerEvent,
  LiveShareViewerRequest,
  LiveShareViewerResult,
} from '@canopy/protocol/live-share';
import {
  LIVE_SHARE_HELLO_FEATURES,
  LiveShareHelloPersonSchema,
} from '@canopy/protocol/remote-control';
import { RpcRemoteError } from '../remote-control/transport/rpc-peer';
import type { DeviceKeyPair } from '../remote-control/crypto/device-key';
import { LiveShareViewerConnection } from '../remote-control/live-share/viewer-connection';
import type {
  RelayClientOptions,
  RemoteRelay,
} from '../remote-control/transport/relay-client';
import type { LiveShareMediaRangeRequest } from './media-source';
import { errorField, type LiveShareWebCore } from './web-core-calls';

export const LIVE_SHARE_SHARED_WITH_ME_POLL_MS = 60_000;
export const LIVE_SHARE_SHARED_WITH_ME_IDLE_POLL_MS = 10 * 60_000;
const FOCUS_REFRESH_MIN_MS = 60_000;
const MAX_LISTED_SHARES = 200;
const MAX_PRESENCE_CONNECTIONS = 10;
export const LIVE_SHARE_ACTIVITY_SEEN_SLACK_MS = 20_000;

export interface LiveShareViewerServiceOptions {
  readonly web: LiveShareWebCore;
  readonly identity: () => Promise<{
    identity: DeviceKeyPair;
    deviceInfo: () => DeviceRelayDeviceInfo;
  }>;
  readonly fetchToken: (
    deviceId: string,
    grantId: string,
  ) => Promise<DeviceRelayTokenResponse>;
  readonly isRemoval: (error: unknown) => boolean;
  readonly createRelay: (options: RelayClientOptions) => RemoteRelay;
  readonly emit: (event: LiveShareViewerEvent) => void;
  readonly notify: (share: LiveShareSharedWithMe) => void;
  readonly signedIn: () => boolean;
  readonly signals?: (onSignal: () => void) => () => void;
  readonly log?: (message: string, details?: unknown) => void;
  readonly onTunnelsChange?: (grantId: string) => void;
  readonly onViewClosed?: (grantId: string) => void;
  readonly media?: {
    mint(
      grantId: string,
      fileRootId: string,
      relativePath: string,
    ): string | null;
    release(grantId: string, url: string): void;
  };
}

function activityMs(share: LiveShareSharedWithMe): number | null {
  if (share.activityAt === undefined || share.activityAt === null) return null;
  const ms = Date.parse(share.activityAt);
  return Number.isNaN(ms) ? null : ms;
}

export function isUnderAvatarPrefix(image: string, prefix: string): boolean {
  let url: URL;
  let base: URL;
  try {
    url = new URL(image);
    base = new URL(prefix);
  } catch {
    return false;
  }
  return (
    (base.protocol === 'https:' || base.protocol === 'http:') &&
    url.origin === base.origin &&
    url.username === '' &&
    url.password === '' &&
    base.pathname.endsWith('/') &&
    url.pathname.startsWith(base.pathname) &&
    !/%2f|%5c/i.test(url.pathname) &&
    url.href.startsWith(prefix)
  );
}

export class LiveShareViewerService {
  private shares: LiveShareSharedWithMe[] = [];
  private readonly online = new Map<string, boolean>();
  private readonly entryNames = new Map<string, string>();
  private avatarPrefix: string | null = null;
  private readonly accepted = new Set<string>();
  private readonly seenThrough = new Map<string, number>();
  private readonly arrived = new Set<string>();
  private webClockOffsetMs = 0;
  private readonly connections = new Map<string, LiveShareViewerConnection>();
  private readonly known = new Set<string>();
  private readonly open = new Set<string>();
  private loadedOnce = false;
  private started = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private refreshing: Promise<void> | null = null;
  private again: Promise<void> | null = null;
  private stopSignals: (() => void) | null = null;
  private dismissable = false;
  private generation = 0;
  private lastLoadAt = 0;
  private active = false;

  constructor(private readonly options: LiveShareViewerServiceOptions) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopSignals =
      this.options.signals?.(() => void this.refreshSoon()) ?? null;
    void this.refresh();
  }

  stop(): void {
    this.generation += 1;
    this.refreshing = null;
    this.again = null;
    this.stopSignals?.();
    this.stopSignals = null;
    this.options.emit({ type: 'reset' });
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const connection of this.connections.values()) connection.dispose();
    this.connections.clear();
    for (const grantId of this.open) this.options.onViewClosed?.(grantId);
    this.open.clear();
    this.shares = [];
    this.entryNames.clear();
    this.avatarPrefix = null;
    this.accepted.clear();
    this.seenThrough.clear();
    this.arrived.clear();
    this.webClockOffsetMs = 0;
    this.known.clear();
    this.loadedOnce = false;
    this.active = false;
    this.dismissable = false;
  }

  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const generation = this.generation;
    const run = this.load(generation).finally(() => {
      if (this.refreshing === run) this.refreshing = null;
      if (generation !== this.generation) return;
      this.lastLoadAt = Date.now();
      this.schedule();
    });
    this.refreshing = run;
    return run;
  }

  refreshSoon(): Promise<void> {
    if (!this.refreshing) return this.refresh();
    const generation = this.generation;
    const next = (): Promise<void> => {
      this.again = null;
      return generation === this.generation
        ? this.refresh()
        : Promise.resolve();
    };
    this.again ??= this.refreshing.then(next, next);
    return this.again;
  }

  refreshOnFocus(): void {
    if (Date.now() - this.lastLoadAt < FOCUS_REFRESH_MIN_MS) return;
    void this.refresh();
  }

  private schedule(): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.refresh(),
      this.active
        ? LIVE_SHARE_SHARED_WITH_ME_POLL_MS
        : LIVE_SHARE_SHARED_WITH_ME_IDLE_POLL_MS,
    );
    this.timer.unref?.();
  }

  tunnels(grantId: string): ReturnType<LiveShareViewerConnection['tunnels']> {
    return this.open.has(grantId)
      ? (this.connections.get(grantId)?.tunnels() ?? null)
      : null;
  }

  async readRange(
    grantId: string,
    request: LiveShareMediaRangeRequest,
  ): Promise<LiveShareRangeReadResult> {
    const connection = this.open.has(grantId)
      ? this.connections.get(grantId)
      : undefined;
    if (!connection?.serves().has(LIVE_SHARE_HELLO_FEATURES.byteRange))
      throw new Error('This view reads no ranges.');
    return LiveShareRangeReadResultSchema.parse(
      await connection.call('core.liveShareHost.files.readRange', {
        ...request,
      }),
    );
  }

  isOpen(grantId: string): boolean {
    return this.open.has(grantId);
  }

  ownerName(grantId: string): string | null {
    return (
      this.shares.find((share) => share.grantId === grantId)?.owner.name ?? null
    );
  }

  rows(): LiveShareSharedWithMeRow[] {
    return this.shares.map((share) => ({
      ...this.news(share),
      grantId: share.grantId,
      shareId: share.shareId,
      kind: share.kind,
      title: share.title,
      ownerName: share.owner.name,
      ownerImage: share.owner.image ?? null,
      ...(this.entryNames.has(share.grantId) && {
        entryName: this.entryNames.get(share.grantId),
      }),
      sharedAt: share.sharedAt,
      ownerOnline: this.online.get(share.grantId) ?? null,
      removable: this.dismissable,
    }));
  }

  async handle(
    request: LiveShareViewerRequest,
  ): Promise<LiveShareViewerResult> {
    if (request.type === 'list') {
      await this.refresh();
      return { ok: true, value: this.rows() };
    }
    if (request.type === 'dismiss') return this.dismiss(request.grantId);
    const listed = this.shares.find(
      (share) => share.grantId === request.grantId,
    );
    if (request.type === 'open' && listed && this.unjoinedAudience(listed)) {
      const refused = await this.join(listed.grantId);
      if (refused) return refused;
    }
    if (request.type === 'open' && listed) {
      const wasNew = this.hasNews(listed);
      this.arrived.delete(request.grantId);
      this.open.add(request.grantId);
      this.accept(request.grantId);
      if (wasNew)
        this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
    }
    if (
      request.type === 'close' &&
      (listed !== undefined || this.open.has(request.grantId))
    )
      this.closed(request.grantId);
    const connection =
      this.connections.get(request.grantId) ??
      (listed && request.type === 'open'
        ? await this.connect(listed)
        : undefined);
    if (!connection)
      return listed
        ? {
            ok: false,
            reason: 'offline',
            message: "The owner's computer is offline.",
          }
        : {
            ok: false,
            reason: 'removed',
            message: 'You no longer have access to this share.',
          };
    try {
      switch (request.type) {
        case 'open':
          connection.open();
          return { ok: true, value: null };
        case 'close':
          connection.close();
          await this.syncConnections();
          return { ok: true, value: null };
        case 'call':
          return {
            ok: true,
            value: await connection.call(request.operation, request.params),
          };
        case 'subscribe':
          await connection.subscribe(
            request.subscriptionId,
            request.operation,
            request.params,
          );
          return { ok: true, value: null };
        case 'unsubscribe':
          await connection.unsubscribe(request.subscriptionId);
          return { ok: true, value: null };
        case 'follow':
          await connection.follow(request.following);
          return { ok: true, value: null };
        case 'mediaOpen': {
          if (
            !this.options.media ||
            !this.open.has(request.grantId) ||
            !connection.serves().has(LIVE_SHARE_HELLO_FEATURES.byteRange)
          )
            return {
              ok: false,
              reason: 'unavailable',
              message: "The owner's computer can't show this file here.",
            };
          const url = this.options.media.mint(
            request.grantId,
            request.fileRootId,
            request.relativePath,
          );
          if (url === null)
            return {
              ok: false,
              reason: 'unavailable',
              message: "The owner's computer can't show this file here.",
            };
          const value: LiveShareMediaOpenResult = { url };
          return { ok: true, value };
        }
        case 'mediaClose':
          this.options.media?.release(request.grantId, request.url);
          return { ok: true, value: null };
      }
    } catch (error) {
      if (error instanceof RpcRemoteError)
        return {
          ok: false,
          reason: 'failed',
          message: error.message,
          ...(error.code !== undefined && { code: error.code }),
        };
      return {
        ok: false,
        reason: 'offline',
        message: "The owner's computer is offline.",
      };
    }
  }

  private async load(generation: number): Promise<void> {
    if (!this.options.signedIn()) {
      this.stopConnections();
      return;
    }
    const shares: LiveShareSharedWithMe[] = [];
    let avatarPrefix: string | null = null;
    let webClockOffsetMs: number | null = null;
    let dismissable = false;
    try {
      let cursor: string | undefined;
      do {
        const askedAt = Date.now();
        const page = await this.options.web.sharedWithMe(cursor);
        shares.push(...page.shares);
        avatarPrefix ??= page.accountAvatarUrlPrefix ?? null;
        if (page.readAt !== undefined && webClockOffsetMs === null)
          webClockOffsetMs =
            Date.parse(page.readAt) - (askedAt + Date.now()) / 2;
        dismissable = page.dismissable;
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined && shares.length < MAX_LISTED_SHARES);
    } catch (error) {
      if (generation !== this.generation) return;
      this.active = false;
      this.options.log?.('Shared with you list unavailable', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return;
    }
    if (generation !== this.generation || !this.options.signedIn()) return;
    this.active = shares.length > 0;
    const fresh = shares.filter((share) => !this.known.has(share.grantId));
    if (shares.length < MAX_LISTED_SHARES)
      for (const grantId of this.known)
        if (!shares.some((share) => share.grantId === grantId))
          this.known.delete(grantId);
    for (const share of shares) this.known.add(share.grantId);
    if (this.loadedOnce)
      for (const share of fresh) {
        this.options.notify(share);
        this.arrived.add(share.grantId);
      }
    this.loadedOnce = true;
    this.shares = shares;
    this.avatarPrefix = avatarPrefix;
    if (webClockOffsetMs !== null) this.webClockOffsetMs = webClockOffsetMs;
    for (const share of shares) {
      if (!this.seenThrough.has(share.grantId))
        this.seenThrough.set(share.grantId, activityMs(share) ?? 0);
    }
    if (shares.length < MAX_LISTED_SHARES)
      for (const grantId of [...this.seenThrough.keys(), ...this.arrived])
        if (!shares.some((share) => share.grantId === grantId)) {
          this.seenThrough.delete(grantId);
          this.arrived.delete(grantId);
        }
    this.dismissable = dismissable;
    for (const grantId of this.entryNames.keys())
      if (!shares.some((share) => share.grantId === grantId))
        this.entryNames.delete(grantId);
    await this.syncConnections();
    if (generation !== this.generation) return;
    this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
  }

  private closed(grantId: string): void {
    this.open.delete(grantId);
    this.arrived.delete(grantId);
    this.seenThrough.set(
      grantId,
      this.webNow() + LIVE_SHARE_ACTIVITY_SEEN_SLACK_MS,
    );
    this.options.onViewClosed?.(grantId);
  }

  private webNow(): number {
    return Date.now() + this.webClockOffsetMs;
  }

  private news(
    share: LiveShareSharedWithMe,
  ): Pick<LiveShareSharedWithMeRow, 'unread' | 'invited'> {
    const { grantId } = share;
    if (this.open.has(grantId)) return {};
    const activity = activityMs(share);
    const seen = this.seenThrough.get(grantId);
    return {
      ...(activity !== null &&
        seen !== undefined &&
        activity > seen && { unread: true }),
      ...((this.arrived.has(grantId) ||
        (share.opened === false && !this.accepted.has(grantId))) && {
        invited: true,
      }),
    };
  }

  private hasNews(share: LiveShareSharedWithMe): boolean {
    const news = this.news(share);
    return news.unread === true || news.invited === true;
  }

  private async dismiss(grantId: string): Promise<LiveShareViewerResult> {
    if (!this.dismissable)
      return {
        ok: false,
        reason: 'unavailable',
        message: "This can't be removed from your sidebar yet.",
      };
    const generation = this.generation;
    try {
      await this.options.web.dismissSharedWithMe(grantId);
    } catch (error) {
      this.options.log?.('Shared with you removal failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return {
        ok: false,
        reason: 'failed',
        message: "Couldn't remove it from your sidebar. Try again.",
      };
    }
    await this.refreshing?.catch(() => undefined);
    if (generation !== this.generation) return { ok: true, value: null };
    this.shares = this.shares.filter((share) => share.grantId !== grantId);
    this.entryNames.delete(grantId);
    await this.syncConnections();
    if (generation === this.generation) {
      this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
      void this.refreshSoon();
    }
    return { ok: true, value: null };
  }

  private unjoinedAudience(share: LiveShareSharedWithMe): boolean {
    return (
      (share.access === 'organization' || share.access === 'team') &&
      share.opened !== true &&
      !this.accepted.has(share.grantId)
    );
  }

  private async join(grantId: string): Promise<LiveShareViewerResult | null> {
    const generation = this.generation;
    try {
      await this.options.web.openSharedWithMe(grantId);
    } catch (error) {
      if (errorField(error, 'code') === LIVE_SHARE_ERROR_CODES.viewerLimit)
        return {
          ok: false,
          reason: 'failed',
          code: LIVE_SHARE_ERROR_CODES.viewerLimit,
          message: `This collaboration already has ${LIVE_SHARE_MAX_VIEWERS} people.`,
        };
      this.options.log?.('Live share join not recorded', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return {
        ok: false,
        reason: 'failed',
        message: "Couldn't join this collaboration. Try again.",
      };
    }
    if (generation !== this.generation)
      return {
        ok: false,
        reason: 'removed',
        message: 'You no longer have access to this share.',
      };
    this.accepted.add(grantId);
    const existing = this.connections.get(grantId);
    if (existing?.tokenRefused()) {
      existing.dispose();
      this.connections.delete(grantId);
      this.online.delete(grantId);
    }
    return null;
  }

  private accept(grantId: string): void {
    if (this.accepted.has(grantId)) return;
    this.accepted.add(grantId);
    const generation = this.generation;
    void this.options.web.openSharedWithMe(grantId).catch((error: unknown) => {
      if (generation === this.generation) this.accepted.delete(grantId);
      this.options.log?.('Live share open not recorded', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    });
  }

  private people(people: readonly unknown[]): readonly LiveShareKeyedPerson[] {
    const prefix = this.avatarPrefix;
    return people.flatMap((entry): LiveShareKeyedPerson[] => {
      const parsed = LiveShareHelloPersonSchema.safeParse(entry);
      if (!parsed.success) return [];
      const person = parsed.data;
      return [
        {
          key: person.key,
          ...(person.name !== undefined && { name: person.name }),
          ...(person.image !== undefined &&
            prefix !== null &&
            isUnderAvatarPrefix(person.image, prefix) && {
              image: person.image,
            }),
          external: person.external,
        },
      ];
    });
  }

  private stopConnections(): void {
    for (const connection of this.connections.values()) connection.dispose();
    this.connections.clear();
  }

  private async syncConnections(): Promise<void> {
    const listed = new Map(this.shares.map((share) => [share.grantId, share]));
    const wanted = new Set([
      ...this.shares
        .filter((share) => !this.unjoinedAudience(share))
        .slice(0, MAX_PRESENCE_CONNECTIONS)
        .map((share) => share.grantId),
      ...[...this.open].filter((grantId) => listed.has(grantId)),
    ]);
    for (const [grantId, connection] of this.connections) {
      if (wanted.has(grantId) && connection.tokenRefused()) {
        connection.dispose();
        this.connections.delete(grantId);
        this.online.delete(grantId);
        continue;
      }
      if (wanted.has(grantId)) continue;
      if (!listed.has(grantId)) {
        this.options.emit({ type: 'status', grantId, status: 'removed' });
        this.open.delete(grantId);
        this.options.onViewClosed?.(grantId);
      }
      connection.dispose();
      this.connections.delete(grantId);
      this.online.delete(grantId);
    }
    const generation = this.generation;
    for (const grantId of wanted) {
      if (generation !== this.generation) return;
      const share = listed.get(grantId);
      if (share && !this.connections.has(grantId)) await this.connect(share);
    }
  }

  private async connect(
    share: LiveShareSharedWithMe,
  ): Promise<LiveShareViewerConnection | undefined> {
    const { grantId } = share;
    const existing = this.connections.get(grantId);
    if (existing) return existing;
    const generation = this.generation;
    const { identity, deviceInfo } = await this.options.identity();
    if (generation !== this.generation) return undefined;
    const raced = this.connections.get(grantId);
    if (raced) return raced;
    const connection = new LiveShareViewerConnection({
      grantId,
      hostDeviceId: share.hostDeviceId,
      identity,
      deviceInfo,
      fetchToken: (): Promise<DeviceRelayTokenResponse> =>
        this.options.fetchToken(identity.deviceId, grantId),
      isRemoval: this.options.isRemoval,
      createRelay: this.options.createRelay,
      onStatus: (status, hello): void => {
        if (status === 'removed') {
          this.options.onViewClosed?.(grantId);
          this.refreshOnFocus();
        }
        this.options.emit({
          type: 'status',
          grantId,
          status,
          ...(hello && {
            title: hello.title,
            viewing: hello.viewing,
            serves: hello.serves ?? [],
          }),
          ...(hello?.people && { people: this.people(hello.people) }),
        });
        if (!hello) return;
        const entryName = hello.entryName;
        if (this.entryNames.get(grantId) === entryName) return;
        if (entryName === undefined) this.entryNames.delete(grantId);
        else this.entryNames.set(grantId, entryName);
        this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
      },
      onTokenRefused: (): void => this.refreshOnFocus(),
      onOwnerOnline: (online): void => {
        if (this.online.get(grantId) === online) return;
        this.online.set(grantId, online);
        this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
      },
      onFrame: (subscriptionId, frame): void =>
        this.options.emit({ type: 'frame', grantId, subscriptionId, frame }),
      onTunnelsChange: (): void => this.options.onTunnelsChange?.(grantId),
    });
    this.connections.set(grantId, connection);
    connection.start();
    if (this.open.has(grantId)) connection.open();
    return connection;
  }
}
