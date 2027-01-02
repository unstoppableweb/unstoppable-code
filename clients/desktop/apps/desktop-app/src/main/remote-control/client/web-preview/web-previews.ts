import { classifyError } from '@canopy/protocol/app-errors/classification';
import { PREVIEW_PARTITION_GENERATIONS } from './preview-certificates';
import type { PreviewTunnels } from './preview-proxy';

export interface WebPreviewConnection {
  readonly tunnels: PreviewTunnels | null;
  readonly hasOpenSession: boolean;
  readonly ended: boolean;
}

export interface WebPreviewProxy {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
  setTunnels(tunnels: PreviewTunnels | null): void;
  close(): Promise<void>;
}

export interface WebPreviewPartition {
  readonly name: string;
  close(): Promise<void>;
  retire(): Promise<void>;
}

export interface WebPreviewTrust {
  generation: number;
  trusted: readonly string[];
}

export type WebPreviewTrustOutcome = 'trusted' | 'limit' | 'unavailable';

export interface WebPreviewsDeps {
  connection(deviceId: string): WebPreviewConnection | null;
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
  private readonly trusts = new Map<string, WebPreviewTrust>();
  private readonly granting = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: WebPreviewsDeps) {}

  available(deviceId: string): boolean {
    const connection = this.deps.connection(deviceId);
    return (
      this.deps.allowed() &&
      connection !== null &&
      connection.hasOpenSession &&
      connection.tunnels !== null
    );
  }

  open(deviceId: string): Promise<string> {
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
    if (this.entries.get(deviceId)?.state !== 'open') throw unavailable();
    return preview.partition.name;
  }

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

  updateAll(): void {
    for (const deviceId of Array.from(this.entries.keys()))
      this.update(deviceId);
  }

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
    this.update(deviceId);
    return this.entries.get(deviceId) === entry ? 'trusted' : 'unavailable';
  }

  onSessionLost(listener: (deviceId: string) => void): () => void {
    this.sessionLostListeners.add(listener);
    return () => this.sessionLostListeners.delete(listener);
  }

  onClosed(listener: (deviceId: string) => void): () => void {
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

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
    await Promise.allSettled([
      preview.trust.trusted.length > 0
        ? preview.partition.retire()
        : preview.partition.close(),
      preview.proxy.close(),
    ]);
  }
}
