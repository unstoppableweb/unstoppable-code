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

const SPEECH_PATH = '/v4/ai/speech-model';
const SPEECH_SPEC_VERSION = '4';
const GATEWAY_PROTOCOL_VERSION = '0.0.1';
const GATEWAY_TIMEOUT_MS = 10_000;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 48_000;

const AUDIO_BASE_SECONDS = 5;
const AUDIO_SECONDS_PER_CHARACTER = 0.5;
const AUDIO_MAX_SECONDS = 120;
const AUDIO_ENVELOPE_BYTES = 64 * 1024;

function maxAudioSeconds(text: string): number {
  return Math.min(
    AUDIO_MAX_SECONDS,
    AUDIO_BASE_SECONDS +
      cloudSpeechTextLength(text) * AUDIO_SECONDS_PER_CHARACTER,
  );
}

function maxAudioBytes(seconds: number): number {
  return Math.ceil(seconds * MAX_SAMPLE_RATE) * 2;
}

function maxEncodedLength(bytes: number): number {
  return Math.ceil((bytes + AUDIO_ENVELOPE_BYTES) / 3) * 4;
}

export interface SpeechGatewayConfig {
  readonly url: string;
  readonly apiKey: string;
}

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
  readonly pcm16: Buffer;
  readonly sampleRate: number;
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
    await response.body?.cancel().catch(() => undefined);
    throw new SpeechGatewayError('http', response.status);
  }
  const maxSeconds = maxAudioSeconds(request.text);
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
