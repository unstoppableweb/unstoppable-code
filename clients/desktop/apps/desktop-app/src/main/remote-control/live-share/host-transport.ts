import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_HOST_ERROR_CODES,
  type LiveShareHostScope,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import type { DeviceRelayDeviceInfo } from '@canopy/protocol/device-relay';
import { REMOTE_METHODS } from '@canopy/protocol/remote-control';
import {
  LIVE_SHARE_HOST_MAX_VIEWERS,
  LIVE_SHARE_RANGE_CALLS_PER_SECOND,
  LIVE_SHARE_RANGE_READS_IN_FLIGHT,
  LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_DEVICE,
  LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_SHARE,
} from '@canopy/protocol/live-share';
import {
  LIVE_SHARE_HELLO_FEATURES,
  LIVE_SHARE_SERVED_FEATURES,
  LiveShareFollowParamsSchema,
  LiveShareHelloParamsSchema,
  LIVE_SHARE_MAX_STREAMS_PER_SESSION,
  LIVE_SHARE_SESSION_ERROR_CODES,
  LIVE_SHARE_SESSION_EVENTS,
  LIVE_SHARE_SESSION_METHODS,
  LIVE_SHARE_VIEWER_OPERATIONS,
  LiveShareCallParamsSchema,
  LiveShareSubscribeParamsSchema,
  LiveShareUnsubscribeParamsSchema,
  isLiveShareViewerCall,
  isLiveShareViewerStream,
  liveShareHelloAsks,
  type LiveShareHelloPerson,
  type LiveShareHelloResult,
  type LiveShareViewerCall,
  type LiveShareViewerStream,
} from '@canopy/protocol/remote-control';
import type { DeviceKeyPair } from '../crypto/device-key';
import type { SecretSafe } from '../../agent-secrets/secret-safe-view';
import {
  LIVE_SHARE_EARLIER_VIEWER,
  type LiveShareViewerSessionFeatures,
} from '../../live-share/comment-forwarding';
import type {
  LiveShareRelayFrame,
  LiveShareRelayPresence,
  RemoteRelay,
} from '../transport/relay-client';
import { RpcPeer, RpcPublicError } from '../transport/rpc-peer';
import {
  RemoteSessionManager,
  type HandshakeAdmission,
  type RelayFrameSendFailure,
  type RelayFrameSendOptions,
  type RelayTransport,
  type SecureSession,
  type SessionGrant,
} from '../transport/session-manager';
import {
  TunnelStreamMux,
  type TunnelOpenDecision,
  type TunnelOpenRequest,
} from '@canopy/core-runtime/node/loopback-tunnel';

export interface LiveShareHostCore {
  admit(viewer: LiveShareViewerIdentity): Promise<LiveShareHostScope>;
  query(
    viewer: LiveShareViewerIdentity,
    operation: LiveShareViewerCall,
    params: Record<string, unknown>,
    features: LiveShareViewerSessionFeatures,
  ): Promise<unknown>;
  subscribe(
    viewer: LiveShareViewerIdentity,
    operation: LiveShareViewerStream,
    params: Record<string, unknown>,
    onItem: (item: unknown) => void,
    onEnd: (failure: { code?: string } | null) => void,
    features: LiveShareViewerSessionFeatures,
  ): Promise<() => void>;
}

type LiveShareReply =
  | SecretSafe<unknown>
  | { readonly subscriptionId: string }
  | Readonly<Record<string, never>>;

export interface LiveShareHostTransportOptions {
  readonly relay: RemoteRelay;
  readonly identity: () => DeviceKeyPair;
  readonly core: LiveShareHostCore;
  readonly active: (grantId: string) => boolean;
  readonly secretSafe: (value: unknown) => Promise<SecretSafe<unknown>>;
  readonly log?: (message: string, details?: unknown) => void;
  readonly onPresenceChange?: () => void;
  readonly onViewerSeen?: () => void;
  readonly entryName?: (
    scope: LiveShareHostScope,
  ) => Promise<string | undefined>;
  readonly people?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly LiveShareHelloPerson[]>;
  readonly tunnelOpen?: (
    viewer: LiveShareViewerIdentity,
    request: TunnelOpenRequest,
    signal: AbortSignal,
  ) => Promise<TunnelOpenDecision>;
  readonly tunnelMaxStreams?: number;
}

export const LIVE_SHARE_TUNNEL_MAX_STREAMS = 32;

interface ViewerSession {
  readonly deviceId: string;
  readonly userId: string;
  served: ReadonlySet<string>;
  following: boolean;
}

interface ViewerDevice {
  readonly userId: string;
  readonly peer: DeviceRelayDeviceInfo;
}

interface GrantHost {
  readonly manager: RemoteSessionManager;
  readonly devices: Map<string, ViewerDevice>;
  readonly frameListeners: Set<(deviceId: string, payload: Buffer) => void>;
  readonly onlineListeners: Set<(deviceId: string) => void>;
  readonly offlineListeners: Set<(deviceId: string) => void>;
  readonly undeliverableListeners: Set<(deviceId: string) => void>;
  readonly peers: Set<RpcPeer>;
  readonly peerDevices: Map<RpcPeer, ViewerSession>;
  shareId: string | null;
}

const VIEWER_REQUESTS_PER_SECOND = 40;

const LIVE_SHARE_RANGE_READ_OPERATION = 'core.liveShareHost.files.readRange';

const MAX_GRANT_HOSTS = 256;

const LIVE_SHARE_MAX_PENDING_FRAMES = 256;

const MAX_REQUEST_WINDOWS = 1_024;

const LIVE_SHARE_SESSION_GRANT: SessionGrant = {
  kind: 'desktop',
  kindAuthenticated: true,
  rootDeviceId: null,
  expiresAt: null,
};

function errorField(
  error: unknown,
  field: 'code' | 'kind',
): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown = 'payload' in error ? error.payload : error;
  if (typeof payload !== 'object' || payload === null || !(field in payload))
    return undefined;
  const value: unknown = Reflect.get(payload, field);
  return typeof value === 'string' ? value : undefined;
}

function viewerFailure(error: unknown): RpcPublicError {
  const code = errorField(error, 'code');
  const kind = errorField(error, 'kind');
  if (code === LIVE_SHARE_HOST_ERROR_CODES.notAdmitted)
    return new RpcPublicError(
      'You no longer have access to this share.',
      LIVE_SHARE_SESSION_ERROR_CODES.notAdmitted,
    );
  if (code === LIVE_SHARE_HOST_ERROR_CODES.withheld)
    return new RpcPublicError("This file isn't shared.", code);
  if (code === LIVE_SHARE_HOST_ERROR_CODES.rateLimited)
    return new RpcPublicError(
      'Too many requests. Try again in a moment.',
      code,
    );
  const commentCopy =
    code === undefined ? undefined : LIVE_SHARE_COMMENT_FAILURE_COPY.get(code);
  if (code !== undefined && commentCopy !== undefined)
    return new RpcPublicError(commentCopy, code);
  if (kind === 'not_found')
    return new RpcPublicError(
      'That item is no longer there.',
      LIVE_SHARE_SESSION_ERROR_CODES.notFound,
    );
  return new RpcPublicError("Couldn't load this from the owner's computer.");
}

const LIVE_SHARE_COMMENT_FAILURE_COPY: ReadonlyMap<string, string> = new Map([
  [LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge, 'That message is too long.'],
  [
    LIVE_SHARE_COMMENT_ERROR_CODES.rateLimited,
    'Too many messages. Try again in a minute.',
  ],
  [
    LIVE_SHARE_COMMENT_ERROR_CODES.chatFull,
    "This chat can't take more messages.",
  ],
  [
    LIVE_SHARE_COMMENT_ERROR_CODES.notAuthor,
    'You can delete only your own messages.',
  ],
  [LIVE_SHARE_COMMENT_ERROR_CODES.chatNotShared, "This chat isn't shared."],
]);

function isNotAdmitted(error: unknown): boolean {
  return errorField(error, 'code') === LIVE_SHARE_HOST_ERROR_CODES.notAdmitted;
}

function viewerParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).filter(([key]) => key !== 'viewer'),
  );
}

export class LiveShareHostTransport {
  private readonly grants = new Map<string, GrantHost>();
  private readonly requestWindows = new Map<
    string,
    { start: number; count: number }
  >();
  private readonly rangeWindows = new Map<
    string,
    { start: number; count: number }
  >();
  private readonly rangesInFlight = new Map<string, number>();
  private rangesInFlightTotal = 0;
  private readonly unsubscribers: Array<() => void> = [];
  private disposed = false;

  constructor(private readonly options: LiveShareHostTransportOptions) {
    const { relay } = options;
    if (relay.onLiveShareFrame)
      this.unsubscribers.push(
        relay.onLiveShareFrame((frame) => this.handleFrame(frame)),
      );
    if (relay.onLiveSharePresence)
      this.unsubscribers.push(
        relay.onLiveSharePresence((event) => this.handlePresence(event)),
      );
  }

  private readonly endedPeers = new WeakSet<RpcPeer>();

  private features(
    viewer: LiveShareViewerIdentity,
    peer: RpcPeer,
  ): LiveShareViewerSessionFeatures {
    const served = this.grants
      .get(viewer.grantId)
      ?.peerDevices.get(peer)?.served;
    if (served === undefined) return LIVE_SHARE_EARLIER_VIEWER;
    return {
      room: served.has(LIVE_SHARE_HELLO_FEATURES.room),
      context: served.has(LIVE_SHARE_HELLO_FEATURES.context),
    };
  }

  viewingNow(shareId: string): string[] {
    const viewing: string[] = [];
    for (const [grantId, grant] of this.grants)
      if (grant.shareId === shareId && grant.peers.size > 0)
        viewing.push(grantId);
    return viewing;
  }

  followingNow(shareId: string): string[] {
    const following: string[] = [];
    for (const [grantId, grant] of this.grants)
      if (
        grant.shareId === shareId &&
        Array.from(grant.peerDevices.values()).some(
          (session) => session.following,
        )
      )
        following.push(grantId);
    return following;
  }

  private hostServes(): ReadonlySet<string> {
    return new Set(
      LIVE_SHARE_SERVED_FEATURES.filter(
        (feature) =>
          feature !== LIVE_SHARE_HELLO_FEATURES.tunnel ||
          this.options.tunnelOpen !== undefined,
      ),
    );
  }

  endGrant(
    grantId: string,
    reason: 'removed' | 'unavailable' = 'removed',
  ): void {
    const grant = this.grants.get(grantId);
    if (!grant) return;
    const closeReason = reason === 'removed' ? 'revoked' : 'closed';
    const hadSessions = grant.peers.size > 0;
    for (const peer of Array.from(grant.peers)) {
      peer.notify(LIVE_SHARE_SESSION_EVENTS.ended, { reason });
      peer.close(closeReason);
    }
    for (const deviceId of Array.from(grant.devices.keys())) {
      grant.manager.closePeer(deviceId, closeReason);
      this.requestWindows.delete(deviceId);
    }
    if (reason === 'removed') {
      grant.manager.dispose();
      this.grants.delete(grantId);
    }
    if (hadSessions || reason === 'removed') this.options.onPresenceChange?.();
  }

  endAllGrants(
    reason: 'removed' | 'unavailable' = 'removed',
    keep: ReadonlySet<string> = new Set(),
  ): void {
    for (const grantId of Array.from(this.grants.keys()))
      if (!keep.has(grantId)) this.endGrant(grantId, reason);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    for (const grant of this.grants.values()) {
      for (const peer of Array.from(grant.peers)) peer.close('shutdown');
      grant.manager.dispose();
    }
    this.grants.clear();
  }

  private handleFrame(frame: LiveShareRelayFrame): void {
    const grant = this.grants.get(frame.grantId);
    if (!grant?.devices.has(frame.viewerDeviceId)) return;
    for (const listener of Array.from(grant.frameListeners))
      listener(frame.viewerDeviceId, frame.payload);
  }

  private handlePresence(event: LiveShareRelayPresence): void {
    if (this.disposed) return;
    if (event.type === 'online') {
      if (
        !this.grants.has(event.grantId) &&
        this.grants.size >= MAX_GRANT_HOSTS
      ) {
        this.options.log?.('Live share viewer ignored: too many grants', {
          limit: MAX_GRANT_HOSTS,
        });
        return;
      }
      const grant = this.grantHost(event.grantId);
      grant.devices.set(event.peer.deviceId, {
        userId: event.userId,
        peer: event.peer,
      });
      for (const [peer, session] of grant.peerDevices)
        if (
          session.deviceId === event.peer.deviceId &&
          session.userId !== event.userId
        )
          this.endViewer(event.grantId, peer, 'unavailable');
      for (const listener of Array.from(grant.onlineListeners))
        listener(event.peer.deviceId);
      this.options.onViewerSeen?.();
      return;
    }
    const grant = this.grants.get(event.grantId);
    if (!grant) return;
    const listeners =
      event.type === 'offline'
        ? grant.offlineListeners
        : grant.undeliverableListeners;
    for (const listener of Array.from(listeners))
      listener(event.viewerDeviceId);
    if (event.type === 'offline') {
      grant.devices.delete(event.viewerDeviceId);
      this.requestWindows.delete(event.viewerDeviceId);
      this.releaseIfIdle(event.grantId, grant);
    }
  }

  private releaseIfIdle(grantId: string, grant: GrantHost): void {
    if (
      this.grants.get(grantId) !== grant ||
      grant.devices.size > 0 ||
      grant.peers.size > 0
    )
      return;
    grant.manager.dispose();
    this.grants.delete(grantId);
  }

  private countRequest(
    deviceId: string,
    windows = this.requestWindows,
    limit = VIEWER_REQUESTS_PER_SECOND,
  ): void {
    const now = Date.now();
    if (windows.size > MAX_REQUEST_WINDOWS)
      for (const [id, open] of windows)
        if (now - open.start >= 1_000) windows.delete(id);
    const window = windows.get(deviceId);
    if (!window || now - window.start >= 1_000) {
      windows.set(deviceId, { start: now, count: 1 });
      return;
    }
    window.count += 1;
    if (window.count > limit)
      throw new RpcPublicError(
        'Too many requests. Try again in a moment.',
        LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
      );
  }

  private async servingRange<Result>(
    shareId: string,
    deviceKey: string,
    serve: () => Promise<Result>,
  ): Promise<Result> {
    const share = this.rangesInFlight.get(shareId) ?? 0;
    const device = this.rangesInFlight.get(deviceKey) ?? 0;
    if (
      device >= LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_DEVICE ||
      share >= LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_SHARE ||
      this.rangesInFlightTotal >= LIVE_SHARE_RANGE_READS_IN_FLIGHT
    )
      throw new RpcPublicError(
        'Too many requests. Try again in a moment.',
        LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
      );
    this.rangesInFlight.set(shareId, share + 1);
    this.rangesInFlight.set(deviceKey, device + 1);
    this.rangesInFlightTotal += 1;
    try {
      return await serve();
    } finally {
      this.rangesInFlightTotal -= 1;
      for (const key of [shareId, deviceKey]) {
        const left = (this.rangesInFlight.get(key) ?? 1) - 1;
        if (left <= 0) this.rangesInFlight.delete(key);
        else this.rangesInFlight.set(key, left);
      }
    }
  }

  private grantHost(grantId: string): GrantHost {
    const existing = this.grants.get(grantId);
    if (existing) return existing;
    const frameListeners = new Set<
      (deviceId: string, payload: Buffer) => void
    >();
    const onlineListeners = new Set<(deviceId: string) => void>();
    const offlineListeners = new Set<(deviceId: string) => void>();
    const undeliverableListeners = new Set<(deviceId: string) => void>();
    const devices = new Map<string, ViewerDevice>();
    const subscribe =
      <T>(set: Set<T>) =>
      (listener: T): (() => void) => {
        set.add(listener);
        return () => set.delete(listener);
      };
    const send = (
      deviceId: string,
      payload: Uint8Array,
    ): true | RelayFrameSendFailure =>
      this.options.relay.sendLiveShareFrame?.(grantId, deviceId, payload) ??
      'disconnected';
    function sendFrame(
      deviceId: string,
      payload: Uint8Array,
      options: RelayFrameSendOptions,
    ): boolean | RelayFrameSendFailure;
    function sendFrame(deviceId: string, payload: Uint8Array): boolean;
    function sendFrame(
      deviceId: string,
      payload: Uint8Array,
      options?: RelayFrameSendOptions,
    ): boolean | RelayFrameSendFailure {
      const sent = send(deviceId, payload);
      return options?.includeFailureReason ? sent : sent === true;
    }
    const transport: RelayTransport = {
      sendFrame,
      onFrame: subscribe(frameListeners),
      onPeerOnline: subscribe(onlineListeners),
      onPeerOffline: subscribe(offlineListeners),
      onUndeliverable: subscribe(undeliverableListeners),
    };
    const grant: GrantHost = {
      manager: new RemoteSessionManager({
        transport,
        identity: this.options.identity,
        authorize: (request) => this.authorize(grantId, request),
        onIncomingSession: (session) => this.serve(grantId, session),
      }),
      devices,
      frameListeners,
      onlineListeners,
      offlineListeners,
      undeliverableListeners,
      peers: new Set(),
      peerDevices: new Map(),
      shareId: null,
    };
    this.grants.set(grantId, grant);
    return grant;
  }

  private viewerIdentity(
    grantId: string,
    deviceId: string,
  ): LiveShareViewerIdentity | null {
    const device = this.grants.get(grantId)?.devices.get(deviceId);
    return device ? { grantId, userId: device.userId, deviceId } : null;
  }

  private async authorize(
    grantId: string,
    request: HandshakeAdmission,
  ): Promise<SessionGrant | null> {
    if (
      !this.isActive(grantId) ||
      request.purpose !== 'control' ||
      request.delegation !== null
    )
      return null;
    const viewer = this.viewerIdentity(grantId, request.peerDeviceId);
    if (!viewer) return null;
    try {
      this.countRequest(viewer.deviceId);
      const scope = await this.options.core.admit(viewer);
      const grant = this.grants.get(grantId);
      if (grant) grant.shareId = scope.shareId;
      return LIVE_SHARE_SESSION_GRANT;
    } catch (error) {
      this.options.log?.('Live share viewer refused', {
        stage: request.stage,
        notAdmitted: isNotAdmitted(error),
      });
      if (isNotAdmitted(error)) this.options.onViewerSeen?.();
      return null;
    }
  }

  private serve(grantId: string, session: SecureSession): void {
    const grant = this.grants.get(grantId);
    const viewer = this.viewerIdentity(grantId, session.peerDeviceId);
    if (!grant || !viewer) {
      session.close('revoked');
      return;
    }
    const streams = new Map<string, () => void>();
    let tunnels: TunnelStreamMux | null = null;
    const closeStreams = (): void => {
      for (const close of streams.values()) close();
      streams.clear();
      tunnels?.close();
    };
    const tunnelMux = (): TunnelStreamMux => {
      tunnels ??= new TunnelStreamMux({
        role: 'host',
        transport: {
          notify: (name, payload, options): boolean =>
            peer.notify(name, payload, options),
          request: (method, params, options): Promise<unknown> =>
            peer.request(method, params, options),
          heldBytes: (): number => session.heldBytes,
          onHeldBytesReleased: (listener): (() => void) =>
            session.onHeldBytesReleased(listener),
        },
        open: (request, signal): Promise<TunnelOpenDecision> =>
          this.openTunnel(grantId, peer, request, signal),
        maxStreams:
          this.options.tunnelMaxStreams ?? LIVE_SHARE_TUNNEL_MAX_STREAMS,
      });
      return tunnels;
    };
    const peer = new RpcPeer(session, {
      onEvent: (name, payload): void => {
        if (this.endedPeers.has(peer)) return;
        tunnels?.handleEvent(name, payload);
      },
      onRequest: async (method, params): Promise<unknown> => {
        if (this.endedPeers.has(peer))
          throw new RpcPublicError(
            'Live share is unavailable right now.',
            LIVE_SHARE_SESSION_ERROR_CODES.unavailable,
          );
        if (!this.isActive(grantId)) {
          this.endViewer(grantId, peer, 'unavailable');
          throw new RpcPublicError(
            'Live share is off on this computer.',
            LIVE_SHARE_SESSION_ERROR_CODES.unavailable,
          );
        }
        const current = this.viewerIdentity(grantId, session.peerDeviceId);
        if (current?.userId !== viewer.userId) {
          this.endViewer(grantId, peer, 'unavailable');
          throw new RpcPublicError(
            'Live share is unavailable right now.',
            LIVE_SHARE_SESSION_ERROR_CODES.unavailable,
          );
        }
        try {
          const result =
            method === REMOTE_METHODS.tunnelOpen
              ? await this.serveTunnelOpen(peer, viewer, params, tunnelMux)
              : await this.handleRequest(viewer, method, params, streams, peer);
          if (this.endedPeers.has(peer))
            throw new RpcPublicError(
              'Live share is unavailable right now.',
              LIVE_SHARE_SESSION_ERROR_CODES.unavailable,
            );
          return result;
        } catch (error) {
          if (isNotAdmitted(error)) this.endViewer(grantId, peer);
          throw error instanceof RpcPublicError ? error : viewerFailure(error);
        }
      },
    });
    grant.peers.add(peer);
    grant.peerDevices.set(peer, {
      deviceId: session.peerDeviceId,
      userId: viewer.userId,
      served: new Set(),
      following: false,
    });
    this.options.onPresenceChange?.();
    peer.onClose(() => {
      closeStreams();
      grant.peers.delete(peer);
      grant.peerDevices.delete(peer);
      this.options.onPresenceChange?.();
      this.releaseIfIdle(grantId, grant);
    });
  }

  private isActive(grantId: string): boolean {
    return this.options.active(grantId);
  }

  private serveTunnelOpen(
    peer: RpcPeer,
    viewer: LiveShareViewerIdentity,
    params: unknown,
    mux: () => TunnelStreamMux,
  ): Promise<unknown> {
    this.countRequest(viewer.deviceId);
    const session = this.grants.get(viewer.grantId)?.peerDevices.get(peer);
    if (
      this.options.tunnelOpen === undefined ||
      !session?.served.has(LIVE_SHARE_HELLO_FEATURES.tunnel)
    )
      throw new RpcPublicError(
        'This computer does not serve that request.',
        LIVE_SHARE_SESSION_ERROR_CODES.unknownOperation,
      );
    return mux().serveOpen(params);
  }

  private async openTunnel(
    grantId: string,
    peer: RpcPeer,
    request: TunnelOpenRequest,
    signal: AbortSignal,
  ): Promise<TunnelOpenDecision> {
    const open = this.options.tunnelOpen;
    const session = this.grants.get(grantId)?.peerDevices.get(peer);
    if (
      !open ||
      !session ||
      this.endedPeers.has(peer) ||
      !this.isActive(grantId)
    )
      return { ok: false, code: 'unavailable' };
    const viewer = this.viewerIdentity(grantId, session.deviceId);
    if (viewer?.userId !== session.userId)
      return { ok: false, code: 'unavailable' };
    const decision = await open(viewer, request, signal);
    if (decision.ok && (this.endedPeers.has(peer) || signal.aborted)) {
      decision.socket.destroy();
      return { ok: false, code: 'unavailable' };
    }
    return decision;
  }

  private endViewer(
    grantId: string,
    peer: RpcPeer,
    reason: 'removed' | 'unavailable' = 'removed',
  ): void {
    this.endedPeers.add(peer);
    setImmediate(() => {
      peer.notify(LIVE_SHARE_SESSION_EVENTS.ended, { reason });
      peer.close(reason === 'removed' ? 'revoked' : 'closed');
      this.grants.get(grantId)?.peers.delete(peer);
      this.grants.get(grantId)?.peerDevices.delete(peer);
    });
  }

  private sendItem(
    peer: RpcPeer,
    subscriptionId: string,
    item: SecretSafe<unknown>,
  ): void {
    peer.notify(LIVE_SHARE_SESSION_EVENTS.frame, {
      subscriptionId,
      frame: { kind: 'item', item },
    });
  }

  private async handleRequest(
    viewer: LiveShareViewerIdentity,
    method: string,
    params: unknown,
    streams: Map<string, () => void>,
    peer: RpcPeer,
  ): Promise<LiveShareReply> {
    const { core, secretSafe } = this.options;
    switch (method) {
      case LIVE_SHARE_SESSION_METHODS.hello: {
        this.countRequest(viewer.deviceId);
        const scope = await core.admit(viewer);
        const grant = this.grants.get(viewer.grantId);
        if (grant) grant.shareId = scope.shareId;
        const entryName = liveShareHelloAsks(
          params,
          LIVE_SHARE_HELLO_FEATURES.entryName,
        )
          ? await this.options.entryName?.(scope).catch(() => undefined)
          : undefined;
        const asked = new Set(
          LiveShareHelloParamsSchema.safeParse(params).data?.features ?? [],
        );
        const served = new Set(
          Array.from(this.hostServes()).filter((feature) => asked.has(feature)),
        );
        const session = grant?.peerDevices.get(peer);
        if (session) session.served = served;
        const people = liveShareHelloAsks(
          params,
          LIVE_SHARE_HELLO_FEATURES.identity,
        )
          ? await this.options.people?.(scope).catch(() => undefined)
          : undefined;
        const hello: LiveShareHelloResult = {
          kind: scope.kind,
          title: scope.title,
          ...(entryName !== undefined &&
            entryName.trim() !== '' && { entryName: entryName.slice(0, 256) }),
          ...(asked.has(LIVE_SHARE_HELLO_FEATURES.serves) && {
            serves: Array.from(served),
          }),
          viewing: this.viewingNow(scope.shareId).length,
          ...(people !== undefined && {
            people: people.slice(0, LIVE_SHARE_HOST_MAX_VIEWERS),
          }),
        };
        return secretSafe(hello);
      }
      case LIVE_SHARE_SESSION_METHODS.call: {
        const call = LiveShareCallParamsSchema.safeParse(params);
        const range = call.data?.operation === LIVE_SHARE_RANGE_READ_OPERATION;
        if (range)
          this.countRequest(
            viewer.deviceId,
            this.rangeWindows,
            LIVE_SHARE_RANGE_CALLS_PER_SECOND,
          );
        else this.countRequest(viewer.deviceId);
        if (
          !call.success ||
          !isLiveShareViewerCall(call.data.operation, call.data.version)
        )
          throw new RpcPublicError(
            'This computer does not serve that request.',
            LIVE_SHARE_SESSION_ERROR_CODES.unknownOperation,
          );
        const { operation } = call.data;
        const query = async (): Promise<SecretSafe<unknown>> =>
          secretSafe(
            await core.query(
              viewer,
              operation,
              viewerParams(call.data.params),
              this.features(viewer, peer),
            ),
          );
        return range
          ? this.servingRange(
              `share:${this.grants.get(viewer.grantId)?.shareId ?? viewer.grantId}`,
              `device:${viewer.grantId}:${viewer.deviceId}`,
              query,
            )
          : query();
      }
      case LIVE_SHARE_SESSION_METHODS.subscribe: {
        this.countRequest(viewer.deviceId);
        const request = LiveShareSubscribeParamsSchema.safeParse(params);
        if (
          !request.success ||
          !isLiveShareViewerStream(request.data.operation) ||
          LIVE_SHARE_VIEWER_OPERATIONS.streams[request.data.operation] !==
            request.data.version
        )
          throw new RpcPublicError(
            'This computer does not serve that request.',
            LIVE_SHARE_SESSION_ERROR_CODES.unknownOperation,
          );
        const { subscriptionId, operation } = request.data;
        if (streams.has(subscriptionId)) return { subscriptionId };
        if (streams.size >= LIVE_SHARE_MAX_STREAMS_PER_SESSION)
          throw new RpcPublicError(
            'Too many open views.',
            LIVE_SHARE_SESSION_ERROR_CODES.tooManyStreams,
          );
        let cancelled = false;
        const hold = (): void => {
          cancelled = true;
        };
        streams.set(subscriptionId, hold);
        let chain: Promise<void> = Promise.resolve();
        let ended = false;
        let pending = 0;
        let backlogCheck = false;
        const fellBehind = (): void => {
          ended = true;
          streams.get(subscriptionId)?.();
          streams.delete(subscriptionId);
          this.options.log?.('Live share stream fell behind', {
            limit: LIVE_SHARE_MAX_PENDING_FRAMES,
          });
          this.endViewer(viewer.grantId, peer, 'unavailable');
        };
        let close: () => void;
        try {
          close = await core.subscribe(
            viewer,
            operation,
            viewerParams(request.data.params),
            (item) => {
              if (ended) return;
              pending += 1;
              if (pending > LIVE_SHARE_MAX_PENDING_FRAMES && !backlogCheck) {
                backlogCheck = true;
                setImmediate(() => {
                  backlogCheck = false;
                  if (!ended && pending > LIVE_SHARE_MAX_PENDING_FRAMES)
                    fellBehind();
                });
              }
              chain = chain.then(async () => {
                pending -= 1;
                if (ended) return;
                try {
                  const safe = await secretSafe(item);
                  if (ended || this.endedPeers.has(peer)) return;
                  this.sendItem(peer, subscriptionId, safe);
                } catch {
                  if (ended) return;
                  ended = true;
                  streams.get(subscriptionId)?.();
                  streams.delete(subscriptionId);
                  if (this.endedPeers.has(peer)) return;
                  peer.notify(LIVE_SHARE_SESSION_EVENTS.frame, {
                    subscriptionId,
                    frame: { kind: 'end', code: 'withheld' },
                  });
                }
              });
            },
            (failure) => {
              chain = chain.then(() => {
                if (ended) return;
                const close = streams.get(subscriptionId);
                streams.delete(subscriptionId);
                close?.();
                ended = true;
                if (failure?.code === LIVE_SHARE_HOST_ERROR_CODES.notAdmitted) {
                  this.endViewer(viewer.grantId, peer);
                  return;
                }
                if (failure !== null) {
                  this.endViewer(viewer.grantId, peer, 'unavailable');
                  return;
                }
                if (this.endedPeers.has(peer)) return;
                peer.notify(LIVE_SHARE_SESSION_EVENTS.frame, {
                  subscriptionId,
                  frame: { kind: 'end' },
                });
              });
            },
            this.features(viewer, peer),
          );
        } catch (error) {
          if (streams.get(subscriptionId) === hold)
            streams.delete(subscriptionId);
          throw error;
        }
        const closeByHost = (): void => {
          ended = true;
          close();
        };
        if (cancelled || streams.get(subscriptionId) !== hold) {
          closeByHost();
          return { subscriptionId };
        }
        streams.set(subscriptionId, closeByHost);
        return { subscriptionId };
      }
      case LIVE_SHARE_SESSION_METHODS.follow: {
        this.countRequest(viewer.deviceId);
        const session = this.grants.get(viewer.grantId)?.peerDevices.get(peer);
        const request = LiveShareFollowParamsSchema.safeParse(params);
        if (
          !session?.served.has(LIVE_SHARE_HELLO_FEATURES.layout) ||
          !request.success
        )
          throw new RpcPublicError(
            'This computer does not serve that request.',
            LIVE_SHARE_SESSION_ERROR_CODES.unknownOperation,
          );
        if (session.following !== request.data.following) {
          session.following = request.data.following;
          this.options.onPresenceChange?.();
        }
        return {};
      }
      case LIVE_SHARE_SESSION_METHODS.unsubscribe: {
        this.countRequest(viewer.deviceId);
        const request = LiveShareUnsubscribeParamsSchema.safeParse(params);
        if (request.success) {
          streams.get(request.data.subscriptionId)?.();
          streams.delete(request.data.subscriptionId);
        }
        return {};
      }
      default:
        throw new RpcPublicError(
          'This computer does not serve that request.',
          LIVE_SHARE_SESSION_ERROR_CODES.unknownOperation,
        );
    }
  }
}
