import type {
  DeviceRelayDeviceInfo,
  DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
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
import type { LiveShareWebCore } from './web-core-calls';

/*
 * The viewer side of live share on this desktop (CAN-10120, D9, D17, D22):
 * the "Shared with you" list from the web core, read again when the web
 * signals a change (CAN-10738), on focus and on a timer, an OS notification
 * for each new share, and one connection per listed share that tracks the
 * owner's online dot and carries the view when it is open. Viewer surfaces
 * depend only on a live grant, never on this person's own
 * `canopy-live-share` (D27).
 */

/** How often the list is read while something is shared with this person. */
export const LIVE_SHARE_SHARED_WITH_ME_POLL_MS = 60_000;
/** How often while nothing is shared, or the list can't be read. */
export const LIVE_SHARE_SHARED_WITH_ME_IDLE_POLL_MS = 10 * 60_000;
/** A window focus reads the list again at most this often. */
const FOCUS_REFRESH_MIN_MS = 60_000;
/** The most shares one read of the list takes, across its pages. */
const MAX_LISTED_SHARES = 200;
/** Shares watched for the owner's online dot at once. */
const MAX_PRESENCE_CONNECTIONS = 10;
/**
 * Activity this long after a view closed still counts as seen (CAN-10740):
 * the owner's computer reports a burst at most every 15 seconds, so the
 * report of what the person watched just before leaving can land after.
 */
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
  /**
   * Holds the web's push for this list while started (CAN-10738): each
   * signal reads it again. Returns the stop. Absent, only the poll reads.
   */
  readonly signals?: (onSignal: () => void) => () => void;
  readonly log?: (message: string, details?: unknown) => void;
  /** A share's tunnel to the owner's dev servers opened or went (CAN-10565). */
  readonly onTunnelsChange?: (grantId: string) => void;
  /** A share's view closed, or lost access: its followed pages go. */
  readonly onViewClosed?: (grantId: string) => void;
  /**
   * The view's media URLs (CAN-10565, part 2): PDF, Office files and video,
   * read from the owner's computer in ranges.
   */
  readonly media?: {
    /** Null for a file that isn't read in ranges. */
    mint(
      grantId: string,
      fileRootId: string,
      relativePath: string,
    ): string | null;
    release(grantId: string, url: string): void;
  };
}

/** A share's last activity in the web's time, or null when none is known. */
function activityMs(share: LiveShareSharedWithMe): number | null {
  if (share.activityAt === undefined || share.activityAt === null) return null;
  const ms = Date.parse(share.activityAt);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Whether an avatar URL is under the account-avatar prefix: the same origin
 * and a path inside the prefix's, compared after URL parsing so `..`,
 * encoded separators or credentials can't step outside it.
 */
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
  /** Each share's entry name, from its host's last hello (CAN-10561). */
  private readonly entryNames = new Map<string, string>();
  /**
   * Where this account's web serves account avatars (CAN-10562): the only
   * place a person's avatar from another person's computer may load from.
   */
  private avatarPrefix: string | null = null;
  /**
   * Shares this person opened this session and the web recorded as accepted
   * (CAN-10562). Only an open counts, never the presence connection.
   */
  private readonly accepted = new Set<string>();
  /**
   * Per share, the web's time up to which its activity counts as seen
   * (CAN-10740): when its view last closed, or, for a share first listed
   * this session, its activity then. A share open now is all seen.
   */
  private readonly seenThrough = new Map<string, number>();
  /**
   * Shares that arrived in this session's list after its first read: an
   * invite that reaches the sidebar while the app runs, the owner's
   * re-invite after a removal included. Each shows as new until opened,
   * whether or not the person opened it before (CAN-10740).
   */
  private readonly arrived = new Set<string>();
  /** The web's clock less this computer's, from the last read that said. */
  private webClockOffsetMs = 0;
  private readonly connections = new Map<string, LiveShareViewerConnection>();
  private readonly known = new Set<string>();
  /** Shares whose view is open, connected whatever their place in the list. */
  private readonly open = new Set<string>();
  private loadedOnce = false;
  private started = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private refreshing: Promise<void> | null = null;
  /** A read asked for while one ran: it runs once that one ends. */
  private again: Promise<void> | null = null;
  private stopSignals: (() => void) | null = null;
  /** Whether the web serves removing a row (CAN-10738), from its last read. */
  private dismissable = false;
  /** Bumped by stop(): a read from before belongs to another session. */
  private generation = 0;
  private lastLoadAt = 0;
  /** Whether the last read found shares; the poll slows down when not. */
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
    // Nothing of the previous account stays on screen, and a read it
    // started lands nowhere.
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

  /**
   * The list changed on the web (CAN-10738): a read that starts after this
   * call, so a read already running, begun before the change, doesn't
   * stand in for it. Calls while one waits share it.
   */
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

  /** A window focus: read the list again unless it was read just now. */
  refreshOnFocus(): void {
    if (Date.now() - this.lastLoadAt < FOCUS_REFRESH_MIN_MS) return;
    void this.refresh();
  }

  /** The next poll: every minute while shares exist, rarely when none do. */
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

  /** The open view's streams to the owner's dev servers, if it has them. */
  tunnels(grantId: string): ReturnType<LiveShareViewerConnection['tunnels']> {
    return this.open.has(grantId)
      ? (this.connections.get(grantId)?.tunnels() ?? null)
      : null;
  }

  /**
   * One chunk of a shared file for the view's media URL (CAN-10565). The
   * owner's answer is checked as untrusted: its own schema, and the range
   * asked for.
   */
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

  /** Whether a view of `grantId` is open now. */
  isOpen(grantId: string): boolean {
    return this.open.has(grantId);
  }

  /** The owner's name for a listed share. */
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
    // Any listed share can be opened, wherever it sits in the list.
    const listed = this.shares.find(
      (share) => share.grantId === request.grantId,
    );
    if (request.type === 'open' && listed) {
      const wasNew = this.hasNews(listed);
      this.arrived.delete(request.grantId);
      this.open.add(request.grantId);
      this.accept(request.grantId);
      // Its dot goes as it opens (CAN-10740).
      if (wasNew)
        this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
    }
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
          this.open.delete(request.grantId);
          this.seenThrough.set(
            request.grantId,
            this.webNow() + LIVE_SHARE_ACTIVITY_SEEN_SLACK_MS,
          );
          this.options.onViewClosed?.(request.grantId);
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
    // Read for an account that has since signed out or changed.
    if (generation !== this.generation || !this.options.signedIn()) return;
    this.active = shares.length > 0;
    const fresh = shares.filter((share) => !this.known.has(share.grantId));
    // A share gone from a whole read is forgotten, so coming back (the owner
    // inviting again after a removal) shows its banner again.
    if (shares.length < MAX_LISTED_SHARES)
      for (const grantId of this.known)
        if (!shares.some((share) => share.grantId === grantId))
          this.known.delete(grantId);
    for (const share of shares) this.known.add(share.grantId);
    // The first read after start is what was already shared: no banners.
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
      // First listed this session: what happened before counts as seen.
      if (!this.seenThrough.has(share.grantId))
        this.seenThrough.set(share.grantId, activityMs(share) ?? 0);
    }
    // Only a whole read says a share left (as for `known` above).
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

  /** The web's time now, as its last read put it. */
  private webNow(): number {
    return Date.now() + this.webClockOffsetMs;
  }

  /**
   * What a row shows as new (CAN-10740): activity since the person last had
   * it open (`unread`), or an invite they never opened (`invited`), which
   * includes one that arrived this session and hasn't been opened since. A
   * web on an earlier version reports no activity or opening; an invite that
   * arrives while the app runs still shows.
   */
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

  /**
   * Removes a share from this person's list on the web (CAN-10738), and
   * here once any read already running has landed. The owner's grant
   * stands; the owner adding this person again brings it back, with its
   * banner, once a read has seen it gone.
   */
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
    // A read that began before the web recorded it would put the row back:
    // let it land first. Reads from now on leave it out.
    await this.refreshing?.catch(() => undefined);
    if (generation !== this.generation) return { ok: true, value: null };
    this.shares = this.shares.filter((share) => share.grantId !== grantId);
    this.entryNames.delete(grantId);
    await this.syncConnections();
    if (generation === this.generation) {
      this.options.emit({ type: 'sharedWithMe', shares: this.rows() });
      // Confirms it, and forgets the share so an invite again banners.
      void this.refreshSoon();
    }
    return { ok: true, value: null };
  }

  /**
   * Tells the web this person opened the share, once a session (CAN-10562):
   * only then does their name reach the share's people. A failure, or a web
   * that predates it, is tried again at the next open.
   */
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

  /**
   * The people a host's hello names (CAN-10562). The owner's computer is
   * another account's, so an avatar stays only when it is under this
   * account's own web's account-avatar prefix; any other URL is dropped and
   * the person shows initials, so a share can't make this computer fetch
   * anything else.
   */
  private people(people: readonly unknown[]): readonly LiveShareKeyedPerson[] {
    const prefix = this.avatarPrefix;
    // Each entry on its own: one a later host describes differently is
    // dropped, never the whole list.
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

  /**
   * One connection per share in the first ten (for the owner's online dot)
   * and per open view. A share gone from the whole list was removed; one
   * that only dropped out of the first ten closes quietly.
   */
  private async syncConnections(): Promise<void> {
    const listed = new Map(this.shares.map((share) => [share.grantId, share]));
    const wanted = new Set([
      ...this.shares
        .slice(0, MAX_PRESENCE_CONNECTIONS)
        .map((share) => share.grantId),
      ...[...this.open].filter((grantId) => listed.has(grantId)),
    ]);
    for (const [grantId, connection] of this.connections) {
      // Refused a token while still listed: the owner paused live share.
      // Start over now that the list says the share stands.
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
    // Signed out or switched accounts meanwhile: connect nothing.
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
          // The owner's computer no longer lets this share in: the list,
          // read again, drops it once the web has ended it (CAN-10738).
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
        // The row's "Owner · worktree" line names the entry once its host
        // has said what it's called.
        // A host that stops sending one (an earlier version) drops it.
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
    // A connection made again for an open view keeps the view open.
    if (this.open.has(grantId)) connection.open();
    return connection;
  }
}
