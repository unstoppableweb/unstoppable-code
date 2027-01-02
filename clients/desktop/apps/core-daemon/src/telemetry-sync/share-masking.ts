import { TranscriptMaskingRunner } from '@canopy/core-runtime/node/transcript-masking/runner';
import {
  MAX_TELEMETRY_SHARE_BODY_BYTES,
  type TelemetryPlanPayload,
} from '@canopy/protocol';
import type {
  ShareMaskingJob,
  ShareTextMaskingJob,
} from '../transcript-masking-worker';
import type { MaskedTranscript, StoredTrackedPlan } from './helpers';

declare const __TRANSCRIPT_MASKING_WORKER__: string | undefined;

interface Clippable {
  readonly clipped: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isMaskedTranscript(
  reply: unknown,
): reply is MaskedTranscript & Clippable {
  return (
    isRecord(reply) &&
    typeof reply['body'] === 'string' &&
    typeof reply['contentHash'] === 'string' &&
    typeof reply['clipped'] === 'boolean'
  );
}

function isMaskedPlan(
  reply: unknown,
): reply is TelemetryPlanPayload & Clippable {
  return (
    isRecord(reply) &&
    typeof reply['clientPlanId'] === 'string' &&
    typeof reply['title'] === 'string' &&
    typeof reply['reviewStatus'] === 'string' &&
    typeof reply['clipped'] === 'boolean' &&
    (reply['body'] === undefined || isMaskedTranscript(reply))
  );
}

export function createShareMaskingRunner(): TranscriptMaskingRunner {
  if (typeof __TRANSCRIPT_MASKING_WORKER__ !== 'string')
    throw new Error('This build has no transcript masking worker.');
  return new TranscriptMaskingRunner(
    __TRANSCRIPT_MASKING_WORKER__,
    undefined,
    'code',
  );
}

export class ShareMaskingError extends Error {}

function shareMaskingError(error: unknown, cancelled: boolean): Error {
  const reason = cancelled
    ? 'Sharing was cancelled before anything was sent.'
    : error instanceof Error && error.name === 'TimeoutError'
      ? 'Hiding the secrets in this session took too long.'
      : 'The secrets in this session could not be hidden.';
  return Object.assign(new ShareMaskingError(reason), { cause: error });
}

export class ShareMasking {
  private runner: TranscriptMaskingRunner | undefined;
  private readonly stop = (): void => this.runner?.stop();

  constructor(
    private readonly createRunner: () => TranscriptMaskingRunner,
    private readonly signal: AbortSignal | undefined,
  ) {
    signal?.addEventListener('abort', this.stop, { once: true });
  }

  transcript(transcript: string): Promise<MaskedTranscript & Clippable> {
    return this.mask(
      { transcript, maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES },
      (reply) => (isMaskedTranscript(reply) ? reply : undefined),
    );
  }

  async plan(
    plan: StoredTrackedPlan,
    options: {
      readonly clientChatId: string;
      readonly scrubBotMemory: boolean;
    },
  ): Promise<{ readonly payload: TelemetryPlanPayload } & Clippable> {
    const { clipped, ...payload } = await this.mask(
      { plan, ...options, maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES },
      (reply) => (isMaskedPlan(reply) ? reply : undefined),
    );
    return { payload, clipped };
  }

  async text(job: ShareTextMaskingJob): Promise<string> {
    const { body } = await this.mask(job, (reply) =>
      isMaskedTranscript(reply) ? reply : undefined,
    );
    return body;
  }

  close(): void {
    this.signal?.removeEventListener('abort', this.stop);
    this.stop();
  }

  private async mask<Reply>(
    job: ShareMaskingJob | ShareTextMaskingJob,
    parseReply: (reply: unknown) => Reply | undefined,
  ): Promise<Reply> {
    try {
      this.signal?.throwIfAborted();
      this.runner ??= this.createRunner();
      const masked = await this.runner.run(
        () => Promise.resolve(job),
        parseReply,
      );
      if (masked === undefined) throw new Error('Masking gave no answer');
      return masked;
    } catch (error) {
      throw shareMaskingError(error, this.signal?.aborted === true);
    }
  }
}
