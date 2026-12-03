import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { PreviewTunnels } from './preview-proxy';

/**
 * This computer's previews of paired computers' local web servers
 * (CAN-8742; docs/remote-control-protocol.md "Controller proxy"): for each
 * paired computer whose window session negotiated web preview, a preview
 * proxy and a partition, made on first use.
 *
 * A preview follows its computer's connection:
 *
 * - A session that resumes after a relay drop keeps its streams; nothing
 *   changes here.
 * - While the session is down and the connection retries, the proxy stays
 *   and answers loopback requests with a page saying it isn't connected.
 *   The next session that negotiates web preview carries them again.
 * - A session that opens without web preview (the paired computer turned
 *   it off or revoked it), a connection the paired computer ended, a
 *   released connection, and this computer's flag turning off all close
 *   the preview: the proxy stops and the partition refuses every request.
 *   `onClosed` tells the preview tabs.
 */

/** What a preview needs to know about its computer's connection. */
export interface WebPreviewConnection {
  /** The open session's streams, when it negotiated web preview. */
  readonly tunnels: PreviewTunnels | null;
  readonly hasOpenSession: boolean;
  /** The paired computer ended the session; no retries until reopened. */
  readonly ended: boolean;
}

/** One paired computer's preview proxy, as the manager drives it. */
export interface WebPreviewProxy {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
  setTunnels(tunnels: PreviewTunnels | null): void;
  close(): Promise<void>;
}

/** One paired computer's preview partition. */
export interface WebPreviewPartition {
  readonly name: string;
  close(): Promise<void>;
}

export interface WebPreviewsDeps {
  /** The window connection to `deviceId`, or null when there is none. */
  connection(deviceId: string): WebPreviewConnection | null;
  /** This computer's `canopy-remote-web-preview` flag. */
  allowed(): boolean;
  startProxy(deviceId: string): Promise<WebPreviewProxy>;
  preparePartition(
    deviceId: string,
    proxy: WebPreviewProxy,
  ): Promise<WebPreviewPartition>;
  log?: (message: string, fields: Record<string, number | string>) => void;
}

interface Preview {
  proxy: WebPreviewProxy;
  partition: WebPreviewPartition;
}

/** `done` settles every caller of `open` the same way, after the checks. */
type OpeningEntry = { state: 'opening'; done: Promise<string> };
type Entry = OpeningEntry | { state: 'open'; preview: Preview };

function unavailable(): Error {
  return classifyError(
    new Error("The other computer isn't offering web preview right now."),
    'external.state_changed',
  );
}

export class RemoteWebPreviews {
  private readonly entries = new Map<string, Entry>();
  private readonly closedListeners = new Set<(deviceId: string) => void>();

  constructor(private readonly deps: WebPreviewsDeps) {}

  /** Whether `deviceId` offers web preview to this computer now. */
  available(deviceId: string): boolean {
    const connection = this.deps.connection(deviceId);
    return (
      this.deps.allowed() &&
      connection !== null &&
      connection.hasOpenSession &&
      connection.tunnels !== null
    );
  }

  /**
   * The partition preview tabs of `deviceId` load in, made on first use.
   * Fails unless that computer offers web preview now.
   */
  open(deviceId: string): Promise<string> {
    const entry = this.entries.get(deviceId);
    if (entry?.state === 'open')
      return Promise.resolve(entry.preview.partition.name);
    if (entry?.state === 'opening') return entry.done;
    if (!this.available(deviceId)) return Promise.reject(unavailable());
    const opening: OpeningEntry = {
      state: 'opening',
      done: this.create(deviceId).then(
        (preview) => this.settleOpen(deviceId, opening, preview),
        (error: unknown) => {
          if (this.entries.get(deviceId) === opening)
            this.entries.delete(deviceId);
          throw error;
        },
      ),
    };
    this.entries.set(deviceId, opening);
    return opening.done;
  }

  /** Keeps a made preview only if nothing closed it meanwhile. */
  private async settleOpen(
    deviceId: string,
    opening: OpeningEntry,
    preview: Preview,
  ): Promise<string> {
    if (this.entries.get(deviceId) !== opening) {
      await this.dispose(preview);
      throw unavailable();
    }
    this.entries.set(deviceId, { state: 'open', preview });
    this.update(deviceId);
    // The connection may have changed while it was being made.
    if (this.entries.get(deviceId)?.state !== 'open') throw unavailable();
    return preview.partition.name;
  }

  /**
   * Follows `deviceId`'s connection after its streams or session changed;
   * see the class comment.
   */
  update(deviceId: string): void {
    const entry = this.entries.get(deviceId);
    if (entry?.state !== 'open') {
      if (entry?.state === 'opening' && !this.available(deviceId))
        this.close(deviceId);
      return;
    }
    const connection = this.deps.connection(deviceId);
    if (
      !this.deps.allowed() ||
      connection === null ||
      connection.ended ||
      (connection.hasOpenSession && connection.tunnels === null)
    ) {
      this.close(deviceId);
      return;
    }
    entry.preview.proxy.setTunnels(
      connection.hasOpenSession ? connection.tunnels : null,
    );
  }

  /** Re-checks every preview, as after the flag changed. */
  updateAll(): void {
    for (const deviceId of Array.from(this.entries.keys()))
      this.update(deviceId);
  }

  /** Closes `deviceId`'s preview, if open, and tells its tabs. */
  close(deviceId: string): void {
    const entry = this.entries.get(deviceId);
    if (!entry) return;
    this.entries.delete(deviceId);
    if (entry.state === 'open') void this.dispose(entry.preview);
    this.deps.log?.('Web preview closed', { previews: this.entries.size });
    for (const listener of Array.from(this.closedListeners)) listener(deviceId);
  }

  closeAll(): void {
    for (const deviceId of Array.from(this.entries.keys()))
      this.close(deviceId);
  }

  /** Told when a computer's preview closes, so its tabs close too. */
  onClosed(listener: (deviceId: string) => void): () => void {
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

  private async create(deviceId: string): Promise<Preview> {
    const proxy = await this.deps.startProxy(deviceId);
    try {
      const partition = await this.deps.preparePartition(deviceId, proxy);
      return { proxy, partition };
    } catch (error) {
      await proxy.close();
      throw error;
    }
  }

  private async dispose(preview: Preview): Promise<void> {
    await Promise.allSettled([
      preview.partition.close(),
      preview.proxy.close(),
    ]);
  }
}
