import type { DeviceRelayDeviceInfo } from '@canopy/protocol/device-relay';
import type {
  LiveShareRelayFrame,
  LiveShareRelayPresence,
  RelayConnectionStatus,
  RemoteRelay,
} from '../transport/relay-client';

class Listeners<Args extends unknown[]> {
  private readonly listeners = new Set<(...args: Args) => void>();

  on(listener: (...args: Args) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(...args: Args): void {
    for (const listener of Array.from(this.listeners)) listener(...args);
  }
}

class PeerListeners {
  readonly frames = new Listeners<[peer: string, payload: Buffer]>();
  readonly offline = new Listeners<[peer: string]>();
  readonly online = new Listeners<[peer: string]>();

  onFrame(listener: (peer: string, payload: Buffer) => void): () => void {
    return this.frames.on(listener);
  }

  onPeerOffline(listener: (peer: string) => void): () => void {
    return this.offline.on(listener);
  }

  onPeerOnline(listener: (peer: string) => void): () => void {
    return this.online.on(listener);
  }

  onUndeliverable(): () => void {
    return () => undefined;
  }
}

export class InMemoryRelayHub {
  private readonly endpoints = new Map<string, InMemoryRelayEndpoint>();
  readonly delivered: Array<{ from: string; to: string; bytes: number }> = [];
  private readonly held = new Map<string, Array<() => void>>();

  hold(deviceId: string): void {
    if (!this.held.has(deviceId)) this.held.set(deviceId, []);
  }

  heldCount(deviceId: string): number {
    return this.held.get(deviceId)?.length ?? 0;
  }

  release(deviceId: string): void {
    const frames = this.held.get(deviceId) ?? [];
    this.held.delete(deviceId);
    for (const deliver of frames) deliver();
  }

  private readonly links = new Map<string, number>();

  cut(deviceId: string): void {
    this.links.set(deviceId, this.link(deviceId) + 1);
  }

  private link(deviceId: string): number {
    return this.links.get(deviceId) ?? 0;
  }

  register(endpoint: InMemoryRelayEndpoint): void {
    this.endpoints.set(endpoint.deviceId, endpoint);
    for (const other of Array.from(this.endpoints.values())) {
      if (other !== endpoint) other.notifyPeers();
    }
  }

  unregister(endpoint: InMemoryRelayEndpoint): void {
    if (this.endpoints.get(endpoint.deviceId) !== endpoint) return;
    this.endpoints.delete(endpoint.deviceId);
    for (const other of Array.from(this.endpoints.values())) {
      other.peerOffline(endpoint.deviceId);
    }
  }

  peersOf(deviceId: string): DeviceRelayDeviceInfo[] {
    return Array.from(this.endpoints.values())
      .filter((endpoint) => endpoint.deviceId !== deviceId && endpoint.isOnline)
      .map((endpoint) => endpoint.info());
  }

  route(from: string, to: string, payload: Uint8Array): boolean {
    const target = this.endpoints.get(to);
    if (!target || !target.isOnline) return false;
    const copy = Buffer.from(payload);
    this.delivered.push({ from, to, bytes: copy.byteLength });
    const fromLink = this.link(from);
    const toLink = this.link(to);
    const deliver = (): void => {
      if (this.link(from) !== fromLink || this.link(to) !== toLink) return;
      target.frames.emit(from, copy);
    };
    const held = this.held.get(to);
    if (held) held.push(deliver);
    else setImmediate(deliver);
    return true;
  }
}

export class InMemoryRelayEndpoint
  extends PeerListeners
  implements RemoteRelay
{
  readonly features: ReadonlyArray<string> = [];
  connectionStatus: RelayConnectionStatus = 'stopped';
  isOnline = false;

  constructor(
    private readonly hub: InMemoryRelayHub,
    readonly info: () => DeviceRelayDeviceInfo,
    private readonly onPeersChange: () => void,
  ) {
    super();
  }

  get deviceId(): string {
    return this.info().deviceId;
  }

  get peers(): ReadonlyArray<DeviceRelayDeviceInfo> {
    return this.isOnline ? this.hub.peersOf(this.deviceId) : [];
  }

  start(): void {
    this.isOnline = true;
    this.connectionStatus = 'connected';
    this.hub.register(this);
    this.onPeersChange();
  }

  stop(): void {
    this.isOnline = false;
    this.connectionStatus = 'stopped';
    this.hub.unregister(this);
  }

  announce(): void {
    this.hub.register(this);
  }

  reconnectNow(): void {
    if (!this.isOnline) return;
    this.hub.unregister(this);
    for (const peer of this.hub.peersOf(this.deviceId)) {
      this.peerOffline(peer.deviceId);
    }
    this.hub.register(this);
    this.onPeersChange();
  }

  dropConnection(): void {
    if (!this.isOnline) return;
    const peers = this.hub.peersOf(this.deviceId);
    this.isOnline = false;
    this.connectionStatus = 'stopped';
    this.hub.cut(this.deviceId);
    this.hub.unregister(this);
    for (const peer of peers) this.peerOffline(peer.deviceId);
  }

  restoreConnection(peers: ReadonlyArray<InMemoryRelayEndpoint>): void {
    this.isOnline = true;
    this.connectionStatus = 'connected';
    this.hub.register(this);
    for (const peer of peers) {
      if (!peer.isOnline) continue;
      this.online.emit(peer.deviceId);
      peer.online.emit(this.deviceId);
    }
  }

  notifyPeers(): void {
    this.onPeersChange();
  }

  peerOffline(deviceId: string): void {
    this.offline.emit(deviceId);
    this.onPeersChange();
  }

  sendFrame(peerDeviceId: string, payload: Uint8Array): boolean {
    if (!this.isOnline) return false;
    return this.hub.route(this.deviceId, peerDeviceId, payload);
  }
}

export async function flushRelay(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export interface InMemoryLiveShareGrant {
  readonly grantId: string;
  readonly hostDeviceId: string;
}

export class InMemoryLiveShareRoutes {
  private readonly hosts = new Map<string, InMemoryLiveShareHost>();
  private readonly viewers = new Set<InMemoryLiveShareViewer>();

  constructor(readonly hub: InMemoryRelayHub) {}

  registerHost(host: InMemoryLiveShareHost): void {
    this.hosts.set(host.endpoint.deviceId, host);
    for (const viewer of this.viewers) viewer.hostChanged();
  }

  hostFor(viewer: InMemoryLiveShareViewer): InMemoryLiveShareHost | null {
    const host = this.hosts.get(viewer.grant.hostDeviceId);
    return host?.advertising() ? host : null;
  }

  joinViewer(viewer: InMemoryLiveShareViewer): void {
    this.viewers.add(viewer);
    this.hostFor(viewer)?.viewerOnline(viewer);
  }

  leaveViewer(viewer: InMemoryLiveShareViewer): void {
    if (!this.viewers.delete(viewer)) return;
    this.hostFor(viewer)?.viewerOffline(viewer);
  }

  viewersOf(host: InMemoryLiveShareHost): InMemoryLiveShareViewer[] {
    return Array.from(this.viewers).filter(
      (viewer) => viewer.grant.hostDeviceId === host.endpoint.deviceId,
    );
  }

  toHost(viewer: InMemoryLiveShareViewer, payload: Uint8Array): boolean {
    const host = this.hostFor(viewer);
    if (!host) return false;
    const copy = Buffer.from(payload);
    setImmediate(() => {
      if (this.viewers.has(viewer) && this.hostFor(viewer) === host)
        host.deliver(viewer, copy);
    });
    return true;
  }

  toViewer(
    host: InMemoryLiveShareHost,
    grantId: string,
    viewerDeviceId: string,
    payload: Uint8Array,
  ): boolean {
    const viewer = Array.from(this.viewers).find(
      (entry) =>
        entry.grant.grantId === grantId &&
        entry.deviceId === viewerDeviceId &&
        entry.grant.hostDeviceId === host.endpoint.deviceId,
    );
    if (!viewer) return false;
    const copy = Buffer.from(payload);
    setImmediate(() => {
      if (this.viewers.has(viewer))
        viewer.frames.emit(host.endpoint.deviceId, copy);
    });
    return true;
  }
}

export class InMemoryLiveShareHost {
  features: string[] = [];
  private readonly frames = new Listeners<[LiveShareRelayFrame]>();
  private readonly presence = new Listeners<[LiveShareRelayPresence]>();

  constructor(
    readonly routes: InMemoryLiveShareRoutes,
    readonly endpoint: InMemoryRelayEndpoint,
  ) {}

  advertising(): boolean {
    return this.endpoint.isOnline && this.features.includes('live-share');
  }

  announce(features: string[]): void {
    const before = this.advertising();
    this.features = features;
    this.routes.registerHost(this);
    if (!before && this.advertising())
      for (const viewer of this.routes.viewersOf(this))
        this.viewerOnline(viewer);
  }

  viewerOnline(
    viewer: InMemoryLiveShareViewer,
    userId: string = viewer.userId,
  ): void {
    this.presence.emit({
      type: 'online',
      grantId: viewer.grant.grantId,
      userId,
      peer: viewer.info(),
    });
  }

  viewerOffline(viewer: InMemoryLiveShareViewer): void {
    this.presence.emit({
      type: 'offline',
      grantId: viewer.grant.grantId,
      viewerDeviceId: viewer.deviceId,
    });
  }

  deliver(viewer: InMemoryLiveShareViewer, payload: Buffer): void {
    this.frames.emit({
      grantId: viewer.grant.grantId,
      viewerDeviceId: viewer.deviceId,
      payload,
    });
  }

  onLiveShareFrame(listener: (frame: LiveShareRelayFrame) => void): () => void {
    return this.frames.on(listener);
  }

  onLiveSharePresence(
    listener: (event: LiveShareRelayPresence) => void,
  ): () => void {
    return this.presence.on(listener);
  }

  sendLiveShareFrame(
    grantId: string,
    viewerDeviceId: string,
    payload: Uint8Array,
  ): true | 'disconnected' {
    if (!this.advertising()) return 'disconnected';
    return this.routes.toViewer(this, grantId, viewerDeviceId, payload)
      ? true
      : 'disconnected';
  }
}

export class InMemoryLiveShareViewer
  extends PeerListeners
  implements RemoteRelay
{
  readonly features: ReadonlyArray<string> = [];
  connectionStatus: RelayConnectionStatus = 'stopped';
  private started = false;
  private hostOnline = false;

  constructor(
    readonly routes: InMemoryLiveShareRoutes,
    readonly info: () => DeviceRelayDeviceInfo,
    readonly userId: string,
    readonly grant: InMemoryLiveShareGrant,
    private readonly onPeersChange: (
      peers: ReadonlyArray<DeviceRelayDeviceInfo>,
    ) => void,
  ) {
    super();
  }

  get deviceId(): string {
    return this.info().deviceId;
  }

  get peers(): ReadonlyArray<DeviceRelayDeviceInfo> {
    const host = this.started ? this.routes.hostFor(this) : null;
    return host ? [host.endpoint.info()] : [];
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.connectionStatus = 'connected';
    this.routes.joinViewer(this);
    this.hostChanged();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.connectionStatus = 'stopped';
    this.routes.leaveViewer(this);
    this.hostChanged();
  }

  announce(): void {}

  reconnectNow(): void {
    this.stop();
    this.start();
  }

  hostChanged(): void {
    const online = this.peers.length > 0;
    if (online === this.hostOnline) return;
    this.hostOnline = online;
    const hostId = this.grant.hostDeviceId;
    (online ? this.online : this.offline).emit(hostId);
    this.onPeersChange(this.peers);
  }

  sendFrame(peerDeviceId: string, payload: Uint8Array): boolean {
    if (!this.started || peerDeviceId !== this.grant.hostDeviceId) return false;
    return this.routes.toHost(this, payload);
  }
}
