import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_HOST_ERROR_CODES,
  type LiveShareHostScope,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import type { DeviceRelayDeviceInfo } from '@canopy/protocol/device-relay';
import {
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
  type LiveShareHelloResult,
  type LiveShareViewerCall,
  type LiveShareViewerStream,
} from '@canopy/protocol/remote-control';
import type { DeviceKeyPair } from '../crypto/device-key';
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

/*
 * The live-share host's transport adapter (CAN-10120, D26): the relay socket
 * stays in Electron main, and this is all main does for a viewer. It runs a
 * secure session per viewer desktop over the relay's live-share frames, asks
 * core to admit the viewer by the relay's attestation at every handshake
 * stage and resume, and forwards each allowlisted read to core with that
 * attestation. It keeps no grant list, scope or reads of its own, and shares
 * nothing with Remote Control: no pairing, no `pairedControllers`, no
 * controller mode, no bridge window, no owner IPC.
 */

/** Core as the transport reaches it: admission plus the viewer reads. */
export interface LiveShareHostCore {
  admit(viewer: LiveShareViewerIdentity): Promise<LiveShareHostScope>;
  /** A viewer query, or one of a viewer's own comment instructions. */
  query(
    viewer: LiveShareViewerIdentity,
    operation: LiveShareViewerCall,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  subscribe(
    viewer: LiveShareViewerIdentity,
    operation: LiveShareViewerStream,
    params: Record<string, unknown>,
    onItem: (item: unknown) => void,
    onEnd: (failure: { code?: string } | null) => void,
  ): Promise<() => void>;
}

export interface LiveShareHostTransportOptions {
  readonly relay: RemoteRelay;
  readonly identity: () => DeviceKeyPair;
  readonly core: LiveShareHostCore;
  /**
   * Whether this computer hosts live shares now (the owner's flag and a
   * share with people). False refuses every handshake and request, whatever
   * the relay routes. Required, so the gate can't fail open by omission.
   */
  readonly active: (grantId: string) => boolean;
  /**
   * Applies `secretSafeView` to everything sent to a viewer. Rejects when a
   * value can't be shown safely; the read then fails for the viewer.
   */
  readonly secretSafe: (value: unknown) => Promise<unknown>;
  readonly log?: (message: string, details?: unknown) => void;
  /** Who is watching changed (D15). */
  readonly onPresenceChange?: () => void;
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
  /** The viewer device, and the account it was admitted as, per session. */
  readonly peerDevices: Map<
    RpcPeer,
    { readonly deviceId: string; readonly userId: string }
  >;
  /** The share this grant was last admitted to. */
  shareId: string | null;
}

/**
 * Calls and subscriptions one viewer device may make a second, across its
 * sessions. File reads have their own tighter limit in core.
 */
const VIEWER_REQUESTS_PER_SECOND = 40;

/**
 * Grants the relay may announce at once before the host stops taking new
 * ones (10 people per share, a handful of shares). Admission is still core's.
 */
const MAX_GRANT_HOSTS = 256;

/** Frames one stream may still have waiting on their secret check after a yield. */
const LIVE_SHARE_MAX_PENDING_FRAMES = 256;

/** Rate windows kept before stale ones are swept. */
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

/** The fixed copy a viewer sees for a failed read. Never host text. */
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
  // A viewer's own messages (CAN-10119): fixed copy, the code kept.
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

/** Params a viewer sent, without anything naming who it is. */
function viewerParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).filter(([key]) => key !== 'viewer'),
  );
}

export class LiveShareHostTransport {
  private readonly grants = new Map<string, GrantHost>();
  /** Requests per viewer device in the current second. */
  private readonly requestWindows = new Map<
    string,
    { start: number; count: number }
  >();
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

  /** Sessions ended and about to close: their requests are refused. */
  private readonly endedPeers = new WeakSet<RpcPeer>();

  /** Grant ids with at least one viewer session open now, per share. */
  viewingNow(shareId: string): string[] {
    const viewing: string[] = [];
    for (const [grantId, grant] of this.grants)
      if (grant.shareId === shareId && grant.peers.size > 0)
        viewing.push(grantId);
    return viewing;
  }

  /**
   * Ends access for one grant at once (owner revoke): its viewers are told
   * and every session of the grant closes. Other grants are untouched.
   */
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
    // A pause (hosting stopped) keeps what the relay announced, so viewers
    // reconnect without waiting for the relay to announce them again.
    if (reason === 'removed') {
      grant.manager.dispose();
      this.grants.delete(grantId);
    }
    // Presence changed only when someone was watching, or access ended.
    if (hadSessions || reason === 'removed') this.options.onPresenceChange?.();
  }

  /** Ends every grant's sessions (live share turned off). */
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
    // A frame from a viewer the relay never announced is dropped.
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
      // The relay now attests another account for this device: sessions
      // admitted as the old one (open, or suspended while it was offline)
      // end now, streams included.
      for (const [peer, session] of grant.peerDevices)
        if (
          session.deviceId === event.peer.deviceId &&
          session.userId !== event.userId
        )
          this.endViewer(event.grantId, peer, 'unavailable');
      for (const listener of Array.from(grant.onlineListeners))
        listener(event.peer.deviceId);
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

  /** A grant with no device online and no session open holds nothing. */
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

  /** Throws when one viewer device asks too often. */
  private countRequest(deviceId: string): void {
    const now = Date.now();
    // Windows older than a second count nothing; drop them once the map
    // grows, so devices that never went offline don't pile up.
    if (this.requestWindows.size > MAX_REQUEST_WINDOWS)
      for (const [id, open] of this.requestWindows)
        if (now - open.start >= 1_000) this.requestWindows.delete(id);
    const window = this.requestWindows.get(deviceId);
    if (!window || now - window.start >= 1_000) {
      this.requestWindows.set(deviceId, { start: now, count: 1 });
      return;
    }
    window.count += 1;
    if (window.count > VIEWER_REQUESTS_PER_SECOND)
      throw new RpcPublicError(
        'Too many requests. Try again in a moment.',
        LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
      );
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

  /** The relay's attestation for a viewer device of this grant, or null. */
  private viewerIdentity(
    grantId: string,
    deviceId: string,
  ): LiveShareViewerIdentity | null {
    const device = this.grants.get(grantId)?.devices.get(deviceId);
    return device ? { grantId, userId: device.userId, deviceId } : null;
  }

  /**
   * Admission at hello1, hello3 and resume: only a viewer device the relay
   * announced under this grant, and only while core admits it. A refusal or
   * a core failure refuses the handshake.
   */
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
      // Handshakes count too, so a refused device can't keep core busy.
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
    const closeStreams = (): void => {
      for (const close of streams.values()) close();
      streams.clear();
    };
    const peer = new RpcPeer(session, {
      onEvent: (): void => undefined,
      onRequest: async (method, params): Promise<unknown> => {
        // Ended a moment ago and closing on the next tick: nothing more runs.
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
        // The relay's attestation now: a device the relay announced again
        // under another account (or not at all) no longer speaks for this
        // session.
        const current = this.viewerIdentity(grantId, session.peerDeviceId);
        if (current?.userId !== viewer.userId) {
          this.endViewer(grantId, peer, 'unavailable');
          throw new RpcPublicError(
            'Live share is unavailable right now.',
            LIVE_SHARE_SESSION_ERROR_CODES.unavailable,
          );
        }
        try {
          const result = await this.handleRequest(
            viewer,
            method,
            params,
            streams,
            peer,
          );
          // Access ended while core answered: the answer stays here.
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

  /** One viewer session lost access: told, then closed. */
  private endViewer(
    grantId: string,
    peer: RpcPeer,
    reason: 'removed' | 'unavailable' = 'removed',
  ): void {
    // Refused from now on; the event and close go out on the next tick so
    // the viewer reads why before the session closes.
    this.endedPeers.add(peer);
    setImmediate(() => {
      peer.notify(LIVE_SHARE_SESSION_EVENTS.ended, { reason });
      peer.close(reason === 'removed' ? 'revoked' : 'closed');
      this.grants.get(grantId)?.peers.delete(peer);
      this.grants.get(grantId)?.peerDevices.delete(peer);
    });
  }

  private async handleRequest(
    viewer: LiveShareViewerIdentity,
    method: string,
    params: unknown,
    streams: Map<string, () => void>,
    peer: RpcPeer,
  ): Promise<unknown> {
    const { core, secretSafe } = this.options;
    switch (method) {
      case LIVE_SHARE_SESSION_METHODS.hello: {
        this.countRequest(viewer.deviceId);
        const scope = await core.admit(viewer);
        const grant = this.grants.get(viewer.grantId);
        if (grant) grant.shareId = scope.shareId;
        const hello: LiveShareHelloResult = {
          kind: scope.kind,
          title: scope.title,
          viewing: this.viewingNow(scope.shareId).length,
        };
        return secretSafe(hello);
      }
      case LIVE_SHARE_SESSION_METHODS.call: {
        this.countRequest(viewer.deviceId);
        const call = LiveShareCallParamsSchema.safeParse(params);
        if (
          !call.success ||
          !isLiveShareViewerCall(call.data.operation, call.data.version)
        )
          throw new RpcPublicError(
            'This computer does not serve that request.',
            LIVE_SHARE_SESSION_ERROR_CODES.unknownOperation,
          );
        return secretSafe(
          await core.query(
            viewer,
            call.data.operation,
            viewerParams(call.data.params),
          ),
        );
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
        // Hold the slot while core opens the stream, so concurrent
        // subscribes count against the cap and a duplicate id waits on it.
        // Unsubscribing, or the session closing, cancels the hold.
        let cancelled = false;
        const hold = (): void => {
          cancelled = true;
        };
        streams.set(subscriptionId, hold);
        // Frames go out in order, each after its secret check.
        let chain: Promise<void> = Promise.resolve();
        // Once the stream ended (withheld, or core ended it), nothing more
        // goes out for it.
        let ended = false;
        // Frames waiting on their secret check. A burst in one tick drains
        // before the next, so the backlog is measured after a yield: a
        // stream still that far behind ends the session as unavailable, and
        // the viewer reconnects and loads afresh instead of the host
        // queueing forever.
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
                  // Nothing goes out once the stream or the session ended.
                  if (ended || this.endedPeers.has(peer)) return;
                  peer.notify(LIVE_SHARE_SESSION_EVENTS.frame, {
                    subscriptionId,
                    frame: { kind: 'item', item: safe },
                  });
                } catch {
                  if (ended) return;
                  ended = true;
                  // A frame that can't be shown safely ends the stream.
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
                ended = true;
                streams.delete(subscriptionId);
                if (failure?.code === LIVE_SHARE_HOST_ERROR_CODES.notAdmitted) {
                  this.endViewer(viewer.grantId, peer);
                  return;
                }
                // Any other failure (core-daemon unreachable, the owner's
                // chat stream ending) ends the session as unavailable: the
                // viewer reconnects and opens its streams again.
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
          );
        } catch (error) {
          if (streams.get(subscriptionId) === hold)
            streams.delete(subscriptionId);
          throw error;
        }
        // A close the host asks for (unsubscribe, the session closing, a
        // cancelled hold) is no failure: the end it causes is ignored.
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
