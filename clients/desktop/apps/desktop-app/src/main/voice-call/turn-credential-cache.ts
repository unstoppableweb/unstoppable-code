import {
  VOICE_CALL_LIMITS,
  type VoiceIceServer,
} from '@canopy/protocol/remote-control';
import type { VoiceTurnCredentials } from '@canopy/protocol/canopy-core';

/**
 * Credentials are reused while they outlast the longest call by this much,
 * so a call never outlives its relay credentials. A set with less time left
 * still serves a call while a fresh one can't be had.
 */
const REUSE_MARGIN_MS = 5 * 60_000;
/** After a failed issue, calls skip asking the web core for this long. */
const RETRY_AFTER_FAILURE_MS = 60_000;
/**
 * The web core issues one-hour credentials. Their lifetime is counted from
 * when this computer got them, never longer than this, so a clock behind the
 * server's doesn't keep credentials past the TURN server's expiry.
 */
const MAX_LIFETIME_MS = 60 * 60_000;

export interface TurnCredentialCacheDeps {
  /**
   * `core.voice.turnCredentials.issue` on the web core as the signed-in
   * account, or null when it can't answer (signed out, an older web, not
   * configured, rate limited, offline).
   */
  issue(): Promise<VoiceTurnCredentials | null>;
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
}

interface Held {
  readonly credentials: VoiceTurnCredentials;
  /** Local epoch ms after which they are not used. */
  readonly expiresAt: number;
}

/**
 * The ICE servers for a phone's call (CAN-8471, CAN-8781): STUN and TURN
 * with short-lived credentials the web core issues, never signed here. One
 * set serves every call while it lasts long enough; without one, calls
 * connect directly or not at all. Cleared when the signed-in account changes.
 */
export class TurnCredentialCache {
  private held: Held | null = null;
  private failedAt: number | null = null;
  private pending: Promise<VoiceIceServer[]> | null = null;
  /** Bumped by {@link clear}, so an issue that started before it is dropped. */
  private generation = 0;

  constructor(private readonly deps: TurnCredentialCacheDeps) {}

  /**
   * The servers for a call. With `waitMs`, answers by then at the latest,
   * with whatever still-valid credentials it holds (or none); the issue keeps
   * running and serves the next ask.
   */
  iceServers(waitMs?: number): Promise<VoiceIceServer[]> {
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
    if (waitMs === undefined) return refresh;
    return Promise.race([
      refresh,
      new Promise<VoiceIceServer[]>((resolve) => {
        this.deps.setTimeout(() => {
          resolve(this.fallback(this.deps.now()));
        }, waitMs);
      }),
    ]);
  }

  /** Forgets the credentials: the signed-in account changed. */
  clear(): void {
    this.generation += 1;
    this.held = null;
    this.failedAt = null;
    this.pending = null;
  }

  /** Credentials that still have some time left, or none. */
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
