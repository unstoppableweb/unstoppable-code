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

export type CloudSpeechFallbackReason =
  | 'unfunded'
  | 'policy_blocked'
  | 'payer_unknown'
  | 'unavailable';

const REQUEST_TIMEOUT_MS = 15_000;
const PHRASE_TIMEOUT_MS = 18_000;
interface CloudSpeechPhrase {
  readonly id: string;
  readonly epoch: number;
  readonly text: string;
  readonly cue?: VoiceDeliveryCue;
}

const PHRASE_ID_MAX = 76;
const PHRASE_ID_MIN = 8;

export interface CloudSpeechConnection {
  synthesize(
    params: VoiceSpeechSynthesizeParams,
    signal: AbortSignal,
  ): Promise<VoiceSpeechSynthesizeResult>;
  close(): void;
}

type OpenCloudSpeechConnection = (
  signal: AbortSignal,
) => Promise<CloudSpeechConnection | null>;

class CloudSpeechCancelled extends Error {
  constructor() {
    super('Cloud speech request cancelled');
    this.name = 'CloudSpeechCancelled';
  }
}

export class CloudSpeechFallback extends Error {
  constructor(readonly reason: CloudSpeechFallbackReason) {
    super(`Cloud speech fell back (${reason})`);
    this.name = 'CloudSpeechFallback';
  }
}

function pcm16Base64ToFloat32(base64: string): Float32Array {
  const bytes = Buffer.from(base64, 'base64');
  const count = Math.floor(bytes.length / 2);
  const samples = new Float32Array(count);
  for (let index = 0; index < count; index += 1)
    samples[index] = bytes.readInt16LE(index * 2) / 32_768;
  return samples;
}

function splitCloudSpeechText(text: string): string[] {
  const max = CLOUD_SPEECH_MAX_TEXT;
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
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    const part = rest.slice(0, cut).trim();
    if (part.length > 0) parts.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

function cloudPhraseId(epoch: number, workerId: string): string {
  const id = `p${epoch}-${workerId}`.padEnd(PHRASE_ID_MIN, '0');
  if (id.length <= PHRASE_ID_MAX && CLOUD_SPEECH_ID_PATTERN.test(id)) return id;
  const digest = createHash('sha256').update(workerId).digest('base64url');
  return `p${epoch}-${digest}`.slice(0, PHRASE_ID_MAX);
}

interface CloudSpeechSessionDeps {
  readonly config: CloudTtsConfig;
  readonly surface: () => VoiceSpeechSurface;
  readonly sessionId: string;
  workOwner(): Promise<string | undefined>;
  open: OpenCloudSpeechConnection;
  reply(command: SpeechWorkerCommand): void;
  onFallback(reason: CloudSpeechFallbackReason): void;
  log(message: string, fields: Record<string, string | number>): void;
}

export class CloudSpeechSession {
  private connection: Promise<CloudSpeechConnection | null> | null = null;
  private readonly lifetime = new AbortController();
  private readonly inFlight = new Set<AbortController>();
  private fallenBackReason: CloudSpeechFallbackReason | null = null;
  private closed = false;

  constructor(private readonly deps: CloudSpeechSessionDeps) {}

  get fallenBack(): boolean {
    return this.fallenBackReason !== null;
  }

  warm(): void {
    if (this.closed || this.fallenBack) return;
    const opening = this.open();
    opening.catch(() => {
      if (this.connection === opening) this.connection = null;
    });
  }

  synthesize(event: CloudSpeechPhrase): void {
    void this.answer(event);
  }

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
      PHRASE_TIMEOUT_MS,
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
      ...(cause instanceof CanopyClientError
        ? {
            kind: cause.payload.kind,
            ...(cause.payload.code === undefined
              ? {}
              : { code: cause.payload.code }),
          }
        : {}),
    });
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
        AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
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
  accountId(): Promise<string | null>;
  check(): Promise<boolean>;
  onAccountChange(listener: () => void): () => void;
  now(): number;
}

const AVAILABILITY_TTL_MS = 60_000;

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

  constructor(private readonly deps: CloudSpeechAvailabilityDeps) {
    deps.onAccountChange(() => {
      this.cached = null;
      this.checking = null;
    });
  }

  async available(): Promise<boolean> {
    const accountId = await this.deps.accountId();
    if (accountId === null) return false;
    const cached = this.cached;
    if (
      cached !== null &&
      cached.accountId === accountId &&
      this.deps.now() - cached.at < AVAILABILITY_TTL_MS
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

export const CLOUD_SPEECH_START_WAIT_MS = 1_500;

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
