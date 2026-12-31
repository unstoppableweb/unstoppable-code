import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CLOUD_SPEECH_ID_PATTERN,
  CLOUD_SPEECH_MAX_TEXT,
  findCloudSpeechModel,
  isCloudSpeechModelId,
  renderCloudSpeechText,
  type VoiceDeliveryCue,
  type VoiceSpeechSurface,
  type VoiceSpeechSynthesizeParams,
  type VoiceSpeechSynthesizeResult,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { CloudTtsConfig, LocalTtsFiles } from './config';
import {
  CLOUD_AUDIO_MAX_SAMPLE_RATE,
  CLOUD_AUDIO_MIN_SAMPLE_RATE,
  MAX_CLOUD_AUDIO_SAMPLES,
  type SpeechWorkerCommand,
} from './speech-protocol';
import { trimSilence } from './trim-silence';

/**
 * The paid cloud voice in desktop main (`core.voice.speech.synthesize` on the
 * web core). The speech worker asks main for each phrase (`synthesize`);
 * main asks the web core, as the signed-in account, and answers the worker
 * with the audio or `fallback`. Main is the authority on a session's
 * fallback: once one phrase falls back, every later phrase of the session is
 * answered `fallback` at once, with no request.
 *
 * Timeouts form a ladder: the web core's gateway call 10 s, each request here
 * 15 s, each phrase (its parts included) 18 s, and the worker's backstop
 * 20 s. Nothing retries.
 *
 * A phrase's delivery cue becomes the model's markup here, on the request
 * text only: the worker, captions and the local voice keep the clean words,
 * so a phrase that falls back is spoken without it.
 *
 * Text and audio are never logged; log lines carry reason codes only.
 */

/** Why a session switched to the local voice. */
export type CloudSpeechFallbackReason =
  | 'unfunded'
  | 'policy_blocked'
  | 'unavailable';

const REQUEST_TIMEOUT_MS = 15_000;
const PHRASE_TIMEOUT_MS = 18_000;
/** One phrase the worker asks for. */
interface CloudSpeechPhrase {
  readonly id: string;
  readonly epoch: number;
  readonly text: string;
  readonly cue?: VoiceDeliveryCue;
}

/** Phrase ids leave room for a `-<part>` suffix within the 80-character pattern. */
const PHRASE_ID_MAX = 76;
const PHRASE_ID_MIN = 8;

/** One web core connection that offers the operation. */
export interface CloudSpeechConnection {
  synthesize(
    params: VoiceSpeechSynthesizeParams,
    signal: AbortSignal,
  ): Promise<VoiceSpeechSynthesizeResult>;
  close(): void;
}

/**
 * Opens a connection to the web core as the signed-in account. Null when the
 * web core does not offer the operation; rejects when it can't connect.
 */
type OpenCloudSpeechConnection = (
  signal: AbortSignal,
) => Promise<CloudSpeechConnection | null>;

/** Ends a phrase without a fallback: the session cancelled or closed. */
class CloudSpeechCancelled extends Error {
  constructor() {
    super('Cloud speech request cancelled');
    this.name = 'CloudSpeechCancelled';
  }
}

/** A phrase the cloud voice can't speak, and why. */
class CloudSpeechFallback extends Error {
  constructor(readonly reason: CloudSpeechFallbackReason) {
    super(`Cloud speech fell back (${reason})`);
    this.name = 'CloudSpeechFallback';
  }
}

/** Little-endian signed 16-bit PCM, base64, as mono Float32 samples. */
function pcm16Base64ToFloat32(base64: string): Float32Array {
  const bytes = Buffer.from(base64, 'base64');
  const count = Math.floor(bytes.length / 2);
  const samples = new Float32Array(count);
  for (let index = 0; index < count; index += 1)
    samples[index] = bytes.readInt16LE(index * 2) / 32_768;
  return samples;
}

/**
 * `text` in parts of at most `max` UTF-16 code units (the protocol's unit),
 * each cut at the last sentence end, then the last space, before the limit,
 * or hard when there is neither; never inside a surrogate pair. Parts that
 * are empty or only whitespace are dropped.
 */
function splitCloudSpeechText(
  text: string,
  max: number = CLOUD_SPEECH_MAX_TEXT,
): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = -1;
    const sentence = /[.!?]\s/gu;
    let match: RegExpExecArray | null;
    while ((match = sentence.exec(window)) !== null) cut = match.index + 1;
    if (cut <= 0) cut = window.lastIndexOf(' ');
    if (cut <= 0) {
      cut = max;
      const code = rest.charCodeAt(cut - 1);
      // Never split a surrogate pair.
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    const part = rest.slice(0, cut).trim();
    if (part.length > 0) parts.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

/**
 * The billing phrase id for a worker phrase: `p<epoch>-<id>`, zero-padded to
 * the pattern's minimum. A worker id the pattern can't carry, or too long to
 * leave room for a part suffix, is replaced by its digest.
 */
function cloudPhraseId(epoch: number, workerId: string): string {
  const id = `p${epoch}-${workerId}`.padEnd(PHRASE_ID_MIN, '0');
  if (id.length <= PHRASE_ID_MAX && CLOUD_SPEECH_ID_PATTERN.test(id)) return id;
  const digest = createHash('sha256').update(workerId).digest('base64url');
  return `p${epoch}-${digest}`.slice(0, PHRASE_ID_MAX);
}

interface CloudSpeechSessionDeps {
  readonly config: CloudTtsConfig;
  readonly surface: () => VoiceSpeechSurface;
  /** The billing session id, minted in main; matches the protocol pattern. */
  readonly sessionId: string;
  /** The work-owner claim (`personal`, `org:<uuid>`) for the next phrase. */
  workOwner(): Promise<string | undefined>;
  open: OpenCloudSpeechConnection;
  /** Answers the worker. */
  reply(command: SpeechWorkerCommand): void;
  /** The session's first fallback; called once. */
  onFallback(reason: CloudSpeechFallbackReason): void;
  log(message: string, fields: Record<string, string | number>): void;
  readonly requestTimeoutMs?: number;
  readonly phraseTimeoutMs?: number;
}

/**
 * One read aloud's or call's cloud voice. It opens its web core connection
 * on first use and closes it with the session.
 */
export class CloudSpeechSession {
  private connection: Promise<CloudSpeechConnection | null> | null = null;
  private readonly lifetime = new AbortController();
  private readonly inFlight = new Set<AbortController>();
  private fallenBackReason: CloudSpeechFallbackReason | null = null;
  private closed = false;

  constructor(private readonly deps: CloudSpeechSessionDeps) {}

  /** Whether the session has switched to the local voice. */
  get fallenBack(): boolean {
    return this.fallenBackReason !== null;
  }

  /**
   * Opens the connection now, so the first phrase (often the short line
   * that answers the person's first request) doesn't wait for it. A failed
   * open is retried by that phrase, which falls back as before.
   */
  warm(): void {
    if (this.closed || this.fallenBack) return;
    const opening = this.open();
    opening.catch(() => {
      // Only this attempt: a later one the first phrase started stays.
      if (this.connection === opening) this.connection = null;
    });
  }

  /** The worker's `synthesize`: answers it with audio or `fallback`. */
  synthesize(event: CloudSpeechPhrase): void {
    void this.answer(event);
  }

  /**
   * A cancel epoch (a stop, an interruption): drops the requests in flight.
   * The worker drops their phrases anyway; they never fall back.
   */
  cancel(): void {
    for (const controller of this.inFlight)
      controller.abort(new CloudSpeechCancelled());
    this.inFlight.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancel();
    this.lifetime.abort();
    const connection = this.connection;
    this.connection = null;
    void connection?.then(
      (open) => open?.close(),
      () => undefined,
    );
  }

  private async answer(event: CloudSpeechPhrase): Promise<void> {
    const fallback = (): void =>
      this.deps.reply({
        type: 'synthesized',
        id: event.id,
        epoch: event.epoch,
        outcome: 'fallback',
      });
    if (this.closed || this.fallenBack) {
      fallback();
      return;
    }
    const controller = new AbortController();
    this.inFlight.add(controller);
    const deadline = setTimeout(
      () => controller.abort(new CloudSpeechFallback('unavailable')),
      this.deps.phraseTimeoutMs ?? PHRASE_TIMEOUT_MS,
    );
    try {
      const audio = await this.phrase(event, controller.signal);
      if (controller.signal.aborted) throw abortReason(controller.signal);
      this.deps.reply({
        type: 'synthesized',
        id: event.id,
        epoch: event.epoch,
        outcome: 'audio',
        sampleRate: audio.sampleRate,
        samples: audio.samples,
      });
    } catch (error) {
      const reason: unknown = controller.signal.aborted
        ? abortReason(controller.signal)
        : error;
      if (reason instanceof CloudSpeechCancelled && !this.fallenBack) return;
      this.fallBack(
        reason instanceof CloudSpeechFallback ? reason.reason : 'unavailable',
        reason,
      );
      fallback();
    } finally {
      clearTimeout(deadline);
      this.inFlight.delete(controller);
    }
  }

  private fallBack(reason: CloudSpeechFallbackReason, cause: unknown): void {
    if (this.fallenBack) return;
    this.fallenBackReason = reason;
    this.deps.log('Cloud speech fell back to the local voice', {
      reason,
      cause:
        cause instanceof CloudSpeechFallback
          ? 'unavailable_result'
          : cause instanceof Error
            ? cause.name
            : 'unknown',
      // The web core's typed refusal, never its message.
      ...(cause instanceof CanopyClientError
        ? {
            kind: cause.payload.kind,
            ...(cause.payload.code === undefined
              ? {}
              : { code: cause.payload.code }),
          }
        : {}),
    });
    // The session's other requests can't be played now.
    for (const controller of this.inFlight)
      controller.abort(new CloudSpeechFallback(reason));
    this.deps.onFallback(reason);
  }

  private open(): Promise<CloudSpeechConnection | null> {
    this.connection ??= this.deps.open(this.lifetime.signal);
    return this.connection;
  }

  private async phrase(
    event: CloudSpeechPhrase,
    signal: AbortSignal,
  ): Promise<{ samples: Float32Array; sampleRate: number }> {
    const { config } = this.deps;
    const model = findCloudSpeechModel(config.modelId);
    // The tag opens the first part; the limit applies to the text sent.
    const parts = splitCloudSpeechText(
      model === undefined
        ? event.text
        : renderCloudSpeechText(model, event.text, event.cue),
    );
    if (parts.length === 0) throw new CloudSpeechFallback('unavailable');
    const connection = await raceAbort(this.open(), signal);
    if (connection === null) throw new CloudSpeechFallback('unavailable');
    const phraseId = cloudPhraseId(event.epoch, event.id);
    const chunks: Float32Array[] = [];
    let sampleRate: number | null = null;
    for (const [index, text] of parts.entries()) {
      const workOwner = await raceAbort(this.deps.workOwner(), signal);
      const result = await connection.synthesize(
        {
          modelId: config.modelId,
          voiceId: config.voiceId,
          text,
          ...(config.speed === undefined ? {} : { speed: config.speed }),
          surface: this.deps.surface(),
          sessionId: this.deps.sessionId,
          phraseId: parts.length === 1 ? phraseId : `${phraseId}-${index}`,
          ...(workOwner === undefined ? {} : { workOwner }),
        },
        AbortSignal.any([
          signal,
          AbortSignal.timeout(this.deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS),
        ]),
      );
      if (result.kind === 'unavailable')
        throw new CloudSpeechFallback(
          result.reason === 'unsupported' ? 'unavailable' : result.reason,
        );
      if (
        result.sampleRate < CLOUD_AUDIO_MIN_SAMPLE_RATE ||
        result.sampleRate > CLOUD_AUDIO_MAX_SAMPLE_RATE ||
        (sampleRate !== null && result.sampleRate !== sampleRate)
      )
        throw new CloudSpeechFallback('unavailable');
      sampleRate = result.sampleRate;
      chunks.push(pcm16Base64ToFloat32(result.pcm16Base64));
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (sampleRate === null || total === 0 || total > MAX_CLOUD_AUDIO_SAMPLES)
      throw new CloudSpeechFallback('unavailable');
    const joined = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    return { samples: trimSilence(joined, sampleRate), sampleRate };
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new CloudSpeechCancelled();
}

/** `promise`, or the signal's abort reason once it aborts first. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

interface CloudSpeechAvailabilityDeps {
  /**
   * The signed-in account's id, or null when signed out. A local-only build
   * never has a signed-in cloud account, so it never connects either.
   */
  accountId(): Promise<string | null>;
  /** Whether the web core's manifest has the operation; rejects on failure. */
  check(): Promise<boolean>;
  /** Calls `listener` on every account change; returns its removal. */
  onAccountChange(listener: () => void): () => void;
  now(): number;
  readonly ttlMs?: number;
}

const AVAILABILITY_TTL_MS = 60_000;

/**
 * Whether the cloud voice can speak now: signed in (a local-only build never
 * is) and the web core offers the operation. One cached answer per account for
 * about a minute, cleared on an account change; a check that fails is not
 * cached and counts as unavailable.
 */
export class CloudSpeechAvailability {
  private cached: {
    readonly accountId: string;
    readonly available: boolean;
    readonly at: number;
  } | null = null;
  private checking: {
    readonly accountId: string;
    readonly result: Promise<boolean>;
  } | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: CloudSpeechAvailabilityDeps) {
    deps.onAccountChange(() => {
      this.cached = null;
      this.checking = null;
      for (const listener of this.listeners) listener();
    });
  }

  /** Calls `listener` when the answer may have changed (an account change). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  async available(): Promise<boolean> {
    const accountId = await this.deps.accountId();
    if (accountId === null) return false;
    const cached = this.cached;
    if (
      cached !== null &&
      cached.accountId === accountId &&
      this.deps.now() - cached.at < (this.deps.ttlMs ?? AVAILABILITY_TTL_MS)
    )
      return cached.available;
    if (this.checking?.accountId === accountId) return this.checking.result;
    const checking = {
      accountId,
      result: this.deps.check().then(
        (available) => {
          if (this.checking === checking) {
            this.cached = { accountId, available, at: this.deps.now() };
            this.checking = null;
          }
          return available;
        },
        () => {
          if (this.checking === checking) this.checking = null;
          return false;
        },
      ),
    };
    this.checking = checking;
    return checking.result;
  }

  /**
   * {@link available}, waiting at most `ms` (a session starting on a cold
   * check starts with the local voice; the check still fills the cache).
   */
  availableWithin(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void this.available().then((available) => {
        clearTimeout(timer);
        resolve(available);
      });
    });
  }
}

/** How long a session waits for a cold availability check. */
export const CLOUD_SPEECH_START_WAIT_MS = 1_500;

/**
 * The cloud voice config when the preferences choose a cloud model and it is
 * available, else null (speak with the local voice). `local` is the local
 * voice to fall back to.
 */
export function cloudTtsConfig(
  preferences: Pick<
    PreferencesData,
    'voiceSpeechModel' | 'voiceCloudVoice' | 'voiceSpeakingSpeed'
  >,
  available: boolean,
  local: LocalTtsFiles | null,
): CloudTtsConfig | null {
  const modelId = preferences.voiceSpeechModel;
  if (!available || modelId === undefined || modelId === 'local') return null;
  if (!isCloudSpeechModelId(modelId)) return null;
  const model = findCloudSpeechModel(modelId);
  if (model === undefined) return null;
  const saved = preferences.voiceCloudVoice;
  const voiceId =
    saved !== undefined && model.voices.some((voice) => voice.id === saved)
      ? saved
      : model.defaultVoiceId;
  return {
    kind: 'cloud',
    modelId,
    voiceId,
    ...(preferences.voiceSpeakingSpeed === undefined
      ? {}
      : { speed: preferences.voiceSpeakingSpeed }),
    local,
  };
}
