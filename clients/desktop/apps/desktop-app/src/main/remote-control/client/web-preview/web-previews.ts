import { classifyError } from '@canopy/protocol/app-errors/classification';
import { PREVIEW_PARTITION_GENERATIONS } from './preview-certificates';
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
 *
 * A preview's partition trusts a fixed set of certificates (CAN-8745). A
 * person's grant makes the computer's next generation, trusting one more,
 * and retires the one before; so does reopening a preview whose partition
 * trusted any. At most `PREVIEW_PARTITION_GENERATIONS` per computer per
 * app run, since Electron never frees a partition.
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
  /** Refuses every request for good; a later generation replaced it. */
  retire(): Promise<void>;
}

/** A partition's generation and the certificates it trusts, fixed for its life. */
export interface WebPreviewTrust {
  generation: number;
  trusted: readonly string[];
}

/** The outcome of a person's grant. */
export type WebPreviewTrustOutcome = 'trusted' | 'limit' | 'unavailable';

export interface WebPreviewsDeps {
  /** The window connection to `deviceId`, or null when there is none. */
  connection(deviceId: string): WebPreviewConnection | null;
  /** This computer's `canopy-remote-web-preview` flag. */
  allowed(): boolean;
  startProxy(deviceId: string): Promise<WebPreviewProxy>;
  preparePartition(
    deviceId: string,
    proxy: WebPreviewProxy,
    trust: WebPreviewTrust,
  ): Promise<WebPreviewPartition>;
  log?: (message: string, fields: Record<string, number | string>) => void;
}

interface Preview {
  proxy: WebPreviewProxy;
  partition: WebPreviewPartition;
  trust: WebPreviewTrust;
}

/** `done` settles every caller of `open` the same way, after the checks. */
type OpeningEntry = { state: 'opening'; done: Promise<string> };
type Entry = OpeningEntry | { state: 'open'; preview: Preview };

function generationsUsed(): Error {
  return classifyError(
    new Error(
      "This computer's preview has trusted too many certificates since the app started. Restart the app to preview it again.",
    ),
    'external.state_changed',
  );
}

function unavailable(): Error {
  return classifyError(
    new Error("The other computer isn't offering web preview right now."),
    'external.state_changed',
  );
}

export class RemoteWebPreviews {
  private readonly entries = new Map<string, Entry>();
  private readonly closedListeners = new Set<(deviceId: string) => void>();
  private readonly sessionLostListeners = new Set<(deviceId: string) => void>();
  /** Each computer's newest generation; kept across closes for this run. */
  private readonly trusts = new Map<string, WebPreviewTrust>();
  /** Each computer's grant in progress, so grants run one at a time. */
  private readonly granting = new Map<string, Promise<unknown>>();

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
    // Even an open preview makes no new tab while no session carries it.
    if (!this.available(deviceId)) return Promise.reject(unavailable());
    const entry = this.entries.get(deviceId);
    if (entry?.state === 'open')
      return Promise.resolve(entry.preview.partition.name);
    if (entry?.state === 'opening') return entry.done;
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
      (connection.hasOpenSession && connection.tunnels === null) ||
      // A person's trust ends with the session they gave it in; a drop that
      // resumes keeps the session (CAN-8745).
      (!connection.hasOpenSession && entry.preview.trust.trusted.length > 0)
    ) {
      this.close(deviceId);
      return;
    }
    entry.preview.proxy.setTunnels(
      connection.hasOpenSession ? connection.tunnels : null,
    );
    if (!connection.hasOpenSession)
      for (const listener of Array.from(this.sessionLostListeners))
        listener(deviceId);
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

  /**
   * A person's grant: `deviceId`'s preview moves to a new generation that
   * also trusts `key` (a `certificateTrustKey`), and the one before is
   * retired. Only into `session`, the one the prompt was shown in, while it
   * is still open. `limit` past the generation cap, when nothing changes.
   */
  trust(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<WebPreviewTrustOutcome> {
    const before = this.granting.get(deviceId) ?? Promise.resolve();
    const grant = before.then(
      () => this.grant(deviceId, key, session),
      () => this.grant(deviceId, key, session),
    );
    this.granting.set(deviceId, grant);
    void grant.finally(() => {
      if (this.granting.get(deviceId) === grant) this.granting.delete(deviceId);
    });
    return grant;
  }

  /**
   * `deviceId`'s open session, while it offers preview: its streams, which
   * a resumed session keeps and a replacement negotiates anew (CAN-8745).
   */
  session(deviceId: string): object | null {
    return this.available(deviceId)
      ? (this.deps.connection(deviceId)?.tunnels ?? null)
      : null;
  }

  private async grant(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<WebPreviewTrustOutcome> {
    const entry = this.entries.get(deviceId);
    // Only into the session the prompt was shown in.
    if (entry?.state !== 'open' || this.session(deviceId) !== session)
      return 'unavailable';
    const current = entry.preview.trust;
    if (current.trusted.includes(key)) return 'trusted';
    const generation = current.generation + 1;
    if (generation >= PREVIEW_PARTITION_GENERATIONS) return 'limit';
    const trust: WebPreviewTrust = {
      generation,
      trusted: Object.freeze([...current.trusted, key]),
    };
    this.trusts.set(deviceId, trust);
    const partition = await this.deps.preparePartition(
      deviceId,
      entry.preview.proxy,
      trust,
    );
    if (
      this.entries.get(deviceId) !== entry ||
      this.session(deviceId) !== session
    ) {
      await partition.retire();
      return 'unavailable';
    }
    const retired = entry.preview.partition;
    entry.preview.partition = partition;
    entry.preview.trust = trust;
    await retired.retire();
    // The connection may have changed meanwhile; its rules apply now.
    this.update(deviceId);
    return this.entries.get(deviceId) === entry ? 'trusted' : 'unavailable';
  }

  /**
   * Told when a computer's open preview loses its session (one that ended,
   * not a drop that resumes), so its certificate prompts end (CAN-8745).
   */
  onSessionLost(listener: (deviceId: string) => void): () => void {
    this.sessionLostListeners.add(listener);
    return () => this.sessionLostListeners.delete(listener);
  }

  /** Told when a computer's preview closes, so its tabs close too. */
  onClosed(listener: (deviceId: string) => void): () => void {
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

  /**
   * The generation a newly opened preview uses: the last one again while it
   * trusts nothing, else the next, with nothing trusted.
   */
  private openingTrust(deviceId: string): WebPreviewTrust {
    const last = this.trusts.get(deviceId);
    if (last === undefined) return { generation: 0, trusted: [] };
    if (last.trusted.length === 0) return last;
    const generation = last.generation + 1;
    if (generation >= PREVIEW_PARTITION_GENERATIONS) throw generationsUsed();
    return { generation, trusted: [] };
  }

  private async create(deviceId: string): Promise<Preview> {
    const trust = this.openingTrust(deviceId);
    this.trusts.set(deviceId, trust);
    const proxy = await this.deps.startProxy(deviceId);
    try {
      const partition = await this.deps.preparePartition(
        deviceId,
        proxy,
        trust,
      );
      return { proxy, partition, trust };
    } catch (error) {
      await proxy.close();
      throw error;
    }
  }

  private async dispose(preview: Preview): Promise<void> {
    // A generation that trusted a certificate is never opened again.
    await Promise.allSettled([
      preview.trust.trusted.length > 0
        ? preview.partition.retire()
        : preview.partition.close(),
      preview.proxy.close(),
    ]);
  }
}
