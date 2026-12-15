import 'server-only';
import {
  cloudSpeechTextLength,
  type CloudSpeechModel,
} from '@canopy/protocol/canopy-core';
import { gatewayBaseUrl } from '@/lib/llm-proxy/gateway-base-url';
import {
  isGatewayGenerationId,
  readGatewayCostUsdFromCompletion,
} from '@/lib/llm-proxy/cost-extractor';

/**
 * The AI gateway's speech endpoint for `core.voice.speech.synthesize`. A raw
 * `fetch` like every other gateway call in this app (the `ai` SDK is not a
 * dependency): a 10 s timeout, no redirects and no retry. The desktop's own
 * per-request deadline is 15 s, so the server gives up first and never debits
 * after the desktop has stopped waiting for a reason of its own.
 *
 * The response body is never logged or put in an error: it can echo the text.
 */

/** The path and headers `@ai-sdk/gateway`'s speech model sends. */
const SPEECH_PATH = '/v4/ai/speech-model';
const SPEECH_SPEC_VERSION = '4';
// The gateway answers 400 "Unsupported gateway protocol version" without it.
const GATEWAY_PROTOCOL_VERSION = '0.0.1';
const GATEWAY_TIMEOUT_MS = 10_000;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 48_000;

/**
 * The longest audio a request may return: a generous reading of its text
 * (about five times as slow as the model's slowest speed), and never past
 * the 120 s the desktop accepts for one phrase (`MAX_CLOUD_AUDIO_SAMPLES`).
 * Longer audio is refused as `bad_audio` before it is billed, so a gateway
 * fault cannot charge for audio the desktop would discard.
 */
const AUDIO_BASE_SECONDS = 5;
const AUDIO_SECONDS_PER_CHARACTER = 0.5;
const AUDIO_MAX_SECONDS = 120;
/** Room for a WAV container's chunks and the JSON around the audio. */
const AUDIO_ENVELOPE_BYTES = 64 * 1024;

function maxAudioSeconds(text: string): number {
  return Math.min(
    AUDIO_MAX_SECONDS,
    AUDIO_BASE_SECONDS +
      cloudSpeechTextLength(text) * AUDIO_SECONDS_PER_CHARACTER,
  );
}

/** PCM16 bytes at the highest accepted sample rate, before the rate is known. */
function maxAudioBytes(seconds: number): number {
  return Math.ceil(seconds * MAX_SAMPLE_RATE) * 2;
}

/** The base64 length of `bytes` bytes plus the container's room. */
function maxEncodedLength(bytes: number): number {
  return Math.ceil((bytes + AUDIO_ENVELOPE_BYTES) / 3) * 4;
}

export interface SpeechGatewayConfig {
  readonly url: string;
  readonly apiKey: string;
}

/**
 * The speech URL and key, or null when either is missing. The URL replaces
 * the trailing `/v1` of the gateway base URL, which keeps any proxy path
 * prefix; a base URL without that suffix leaves speech unavailable rather
 * than guessing.
 */
export function readSpeechGatewayConfig(): SpeechGatewayConfig | null {
  const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) return null;
  const base = gatewayBaseUrl();
  if (!/\/v1$/u.test(base)) return null;
  return { url: base.replace(/\/v1$/u, SPEECH_PATH), apiKey };
}

export type SpeechGatewayFailure =
  | 'timeout'
  | 'network'
  | 'http'
  | 'malformed'
  | 'bad_audio';

/** A failed gateway call. Carries no response body and no request text. */
export class SpeechGatewayError extends Error {
  readonly failure: SpeechGatewayFailure;
  readonly status: number | undefined;

  constructor(failure: SpeechGatewayFailure, status?: number) {
    super(
      status === undefined
        ? `Speech gateway call failed (${failure})`
        : `Speech gateway call failed (${failure} ${status})`,
    );
    this.name = 'SpeechGatewayError';
    this.failure = failure;
    this.status = status;
  }
}

export interface SpeechGatewayRequest {
  readonly model: CloudSpeechModel;
  readonly gatewayVoice: string;
  readonly text: string;
  readonly speed: number;
}

export interface SpeechGatewayAudio {
  /** Little-endian signed 16-bit mono PCM. */
  readonly pcm16: Buffer;
  readonly sampleRate: number;
  /** The gateway's cost in USD, when the response reports one. */
  readonly costUsd: number | undefined;
  readonly generationId: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readGenerationId(
  payload: Record<string, unknown>,
  headers: Headers,
): string | undefined {
  const metadata = payload['providerMetadata'];
  const gateway = isRecord(metadata) ? metadata['gateway'] : undefined;
  const candidates: unknown[] = [
    isRecord(gateway) ? gateway['generationId'] : undefined,
    payload['generationId'],
    payload['id'],
    headers.get('x-generation-id'),
  ];
  return candidates.find(isGatewayGenerationId);
}

/**
 * PCM16 mono from a WAV container, or null when `bytes` is not a WAV file.
 * Throws `bad_audio` for a WAV that is not 16-bit mono PCM.
 */
function pcmFromWav(
  bytes: Buffer,
): { pcm16: Buffer; sampleRate: number } | null {
  if (
    bytes.length < 12 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  )
    return null;
  let sampleRate: number | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (body + 16 > bytes.length) break;
      const format = bytes.readUInt16LE(body);
      const channels = bytes.readUInt16LE(body + 2);
      const bits = bytes.readUInt16LE(body + 14);
      if (format !== 1 || channels !== 1 || bits !== 16)
        throw new SpeechGatewayError('bad_audio');
      sampleRate = bytes.readUInt32LE(body + 4);
    } else if (id === 'data') {
      if (sampleRate === undefined) break;
      // A streamed WAV may carry a placeholder size; take what is there.
      const end = Math.min(bytes.length, body + size);
      return { pcm16: bytes.subarray(body, end), sampleRate };
    }
    offset = body + size + (size % 2);
  }
  throw new SpeechGatewayError('bad_audio');
}

function decodeAudio(
  base64: string,
  model: CloudSpeechModel,
  maxSeconds: number,
): { pcm16: Buffer; sampleRate: number } {
  // Checked before decoding, so oversize audio is never copied out in full.
  if (base64.length > maxEncodedLength(maxAudioBytes(maxSeconds)))
    throw new SpeechGatewayError('bad_audio');
  const bytes = Buffer.from(base64, 'base64');
  const decoded = pcmFromWav(bytes) ?? {
    pcm16: bytes,
    sampleRate: model.sampleRate,
  };
  if (
    decoded.pcm16.length === 0 ||
    decoded.pcm16.length % 2 !== 0 ||
    !Number.isInteger(decoded.sampleRate) ||
    decoded.sampleRate < MIN_SAMPLE_RATE ||
    decoded.sampleRate > MAX_SAMPLE_RATE ||
    decoded.pcm16.length / 2 / decoded.sampleRate > maxSeconds
  )
    throw new SpeechGatewayError('bad_audio');
  return decoded;
}

export async function synthesizeWithGateway(
  config: SpeechGatewayConfig,
  request: SpeechGatewayRequest,
): Promise<SpeechGatewayAudio> {
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'ai-gateway-protocol-version': GATEWAY_PROTOCOL_VERSION,
        'ai-model-id': request.model.id,
        'ai-speech-model-specification-version': SPEECH_SPEC_VERSION,
      },
      body: JSON.stringify({
        text: request.text,
        voice: request.gatewayVoice,
        outputFormat: request.model.outputFormat,
        speed: request.speed,
      }),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (error) {
    throw new SpeechGatewayError(
      error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
        ? 'timeout'
        : 'network',
    );
  }
  if (!response.ok) {
    // Drain without reading the body into anything that could be logged.
    await response.body?.cancel().catch(() => undefined);
    throw new SpeechGatewayError('http', response.status);
  }
  const maxSeconds = maxAudioSeconds(request.text);
  // Only a declared length can be checked before reading. A compressed
  // length is smaller, so this stays lenient; a chunked body relies on the
  // checks after decoding and the request timeout.
  const declaredLength = Number(response.headers.get('content-length'));
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > maxEncodedLength(maxAudioBytes(maxSeconds))
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new SpeechGatewayError('bad_audio');
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new SpeechGatewayError(
      error instanceof Error && error.name === 'TimeoutError'
        ? 'timeout'
        : 'malformed',
    );
  }
  if (!isRecord(payload) || typeof payload['audio'] !== 'string')
    throw new SpeechGatewayError('malformed');
  const audio = decodeAudio(payload['audio'], request.model, maxSeconds);
  const costUsd = readGatewayCostUsdFromCompletion(payload);
  return {
    ...audio,
    costUsd:
      costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0
        ? costUsd
        : undefined,
    generationId: readGenerationId(payload, response.headers),
  };
}
