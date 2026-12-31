import {
  VOICE_CALL_LIMITS,
  type VoiceIceServer,
} from '@canopy/protocol/remote-control';
import type { VoiceTurnCredentials } from '@canopy/protocol/canopy-core';

const REUSE_MARGIN_MS = 5 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
const MAX_LIFETIME_MS = 60 * 60_000;

export interface TurnCredentialCacheDeps {
  issue(): Promise<VoiceTurnCredentials | null>;
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
}

interface Held {
  readonly credentials: VoiceTurnCredentials;
  readonly expiresAt: number;
}

export class TurnCredentialCache {
  private held: Held | null = null;
  private failedAt: number | null = null;
  private pending: Promise<VoiceIceServer[]> | null = null;
  private generation = 0;

  constructor(private readonly deps: TurnCredentialCacheDeps) {}

  iceServers(waitMs: number): Promise<VoiceIceServer[]> {
    const now = this.deps.now();
    if (
      this.held !== null &&
      this.held.expiresAt - now > VOICE_CALL_LIMITS.maxCallMs + REUSE_MARGIN_MS
    )
      return Promise.resolve(copy(this.held.credentials));
    if (this.failedAt !== null && now - this.failedAt < RETRY_AFTER_FAILURE_MS)
      return Promise.resolve(this.fallback(now));
    const refresh = (this.pending ??= this.refresh().finally(() => {
      this.pending = null;
    }));
    return Promise.race([
      refresh,
      new Promise<VoiceIceServer[]>((resolve) => {
        this.deps.setTimeout(() => {
          resolve(this.fallback(this.deps.now()));
        }, waitMs);
      }),
    ]);
  }

  clear(): void {
    this.generation += 1;
    this.held = null;
    this.failedAt = null;
    this.pending = null;
  }

  private fallback(now: number): VoiceIceServer[] {
    return this.held !== null && this.held.expiresAt - now > REUSE_MARGIN_MS
      ? copy(this.held.credentials)
      : [];
  }

  private async refresh(): Promise<VoiceIceServer[]> {
    const generation = this.generation;
    const issued = await this.deps.issue().catch(() => null);
    const now = this.deps.now();
    if (generation !== this.generation) return [];
    if (issued === null) {
      this.failedAt = now;
      return this.fallback(now);
    }
    this.held = {
      credentials: issued,
      expiresAt: now + Math.min(issued.expiresAt - now, MAX_LIFETIME_MS),
    };
    this.failedAt = null;
    return copy(issued);
  }
}

function copy(credentials: VoiceTurnCredentials): VoiceIceServer[] {
  return credentials.iceServers
    .slice(0, VOICE_CALL_LIMITS.iceServers)
    .map((server) => ({
      urls: server.urls.slice(0, VOICE_CALL_LIMITS.iceUrlsPerServer),
      ...(server.username === undefined ? {} : { username: server.username }),
      ...(server.credential === undefined
        ? {}
        : { credential: server.credential }),
    }));
}
