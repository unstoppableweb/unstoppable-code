import 'server-only';
import {
  cloudSpeechTextLength,
  findCloudSpeechModel,
  findCloudSpeechVoice,
  isCloudSpeechModelPriced,
  snapCloudSpeechSpeed,
  type VoiceSpeechSynthesizeParams,
  type VoiceSpeechSynthesizeResult,
} from '@canopy/protocol/canopy-core';
import { resolveFundingDecision } from '@/lib/llm-proxy/billing-source';
import { loggerFor } from '@/lib/logger';
import { isModelBlockedForUser } from '@/lib/model-policy/model-policy-service';
import { prisma } from '@/lib/prisma';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
import { verifyWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { debitSpeech, speechCostUsd, speechUsageRequestId } from './billing';
import {
  readSpeechGatewayConfig,
  SpeechGatewayError,
  synthesizeWithGateway,
  type SpeechGatewayFailure,
  type SpeechGatewayAudio,
} from './gateway';
import {
  voiceSpeechCharacterLimiter,
  voiceSpeechInFlightLimiter,
} from './rate-limit';

/**
 * Cloud speech for `core.voice.speech.synthesize`, in a fixed order: the
 * in-flight slot, the catalog allowlist, the verified work owner, model
 * policy, funding, the hourly character budget, the gateway, then the debit.
 * Text and audio are never logged or stored; log lines carry ids, character
 * counts, latency and outcomes only.
 */

const log = loggerFor('voice-speech');

/**
 * Every line this service writes, by the name GCP Logging filters on. The
 * web app has no metrics client, so these lines are a log contract: the
 * log-based metrics and alerts in `docs/voice-speech-runbook.md` filter on
 * these names, and a line that should page someone carries `alert: true`.
 */
export const VOICE_SPEECH_LOG_EVENTS = Object.freeze({
  /** A cap refused the request before the gateway: `outcome`. */
  refused: 'voice_speech_refused',
  /** The catalog, model policy or funding said no: `reason`. */
  unavailable: 'voice_speech_unavailable',
  ownerRefused: 'voice_speech_owner_refused',
  gatewayUnconfigured: 'voice_speech_gateway_unconfigured',
  /** The gateway call failed; `gatewayAnswered` when it returned 200. */
  gatewayFailed: 'voice_speech_gateway_failed',
  /** Paid gateway audio with no price, so not handed out. Pages. */
  unpriced: 'voice_speech_unpriced',
  /** Paid gateway audio whose debit failed, so not handed out. Pages. */
  debitFailed: 'voice_speech_debit_failed',
  synthesized: 'voice_speech_synthesized',
});

/**
 * Failures that come after the gateway answered 200: the call was most
 * likely paid for, and nothing is billed or handed out.
 */
const ANSWERED_FAILURES: ReadonlySet<SpeechGatewayFailure> =
  new Set<SpeechGatewayFailure>(['malformed', 'bad_audio']);

export interface VoiceSpeechCaller {
  readonly id: number;
}

/** A refusal the web-core handler turns into a typed error. */
export type VoiceSpeechRefusal =
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly kind: 'permission_denied'; readonly message: string }
  | { readonly kind: 'gateway_failed' }
  | { readonly kind: 'internal' };

export type VoiceSpeechOutcome =
  | { readonly ok: true; readonly result: VoiceSpeechSynthesizeResult }
  | { readonly ok: false; readonly refusal: VoiceSpeechRefusal };

function answer(result: VoiceSpeechSynthesizeResult): VoiceSpeechOutcome {
  return { ok: true, result };
}

function refused(refusal: VoiceSpeechRefusal): VoiceSpeechOutcome {
  return { ok: false, refusal };
}

async function loadMemberships(
  userId: number,
): Promise<{ id: number; externalId: string }[]> {
  const rows = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(userId),
    select: { organization: { select: { id: true, externalId: true } } },
  });
  return rows.map((row) => row.organization);
}

export async function synthesizeSpeech(
  caller: VoiceSpeechCaller,
  params: VoiceSpeechSynthesizeParams,
): Promise<VoiceSpeechOutcome> {
  const limiterKey = `user:${caller.id}`;
  // 1. The in-flight slot, released on every path below.
  const release = voiceSpeechInFlightLimiter.acquire(limiterKey);
  if (release === null) {
    log.info(VOICE_SPEECH_LOG_EVENTS.refused, {
      userId: caller.id,
      sessionId: params.sessionId,
      phraseId: params.phraseId,
      surface: params.surface,
      outcome: 'in_flight_cap',
    });
    return refused({ kind: 'rate_limited', retryAfterSeconds: 1 });
  }
  try {
    return await synthesizeHeld(caller, params, limiterKey);
  } finally {
    release();
  }
}

async function synthesizeHeld(
  caller: VoiceSpeechCaller,
  params: VoiceSpeechSynthesizeParams,
  limiterKey: string,
): Promise<VoiceSpeechOutcome> {
  const ids = {
    userId: caller.id,
    sessionId: params.sessionId,
    phraseId: params.phraseId,
    surface: params.surface,
  };

  // 2. Allowlist the model and voice; snap the speed to a catalog step. A
  // model that cannot be priced is unsupported, before any gateway spend.
  const model = findCloudSpeechModel(params.modelId);
  const voice =
    model === undefined
      ? undefined
      : findCloudSpeechVoice(model, params.voiceId);
  if (
    model === undefined ||
    voice === undefined ||
    !isCloudSpeechModelPriced(model)
  ) {
    log.info(VOICE_SPEECH_LOG_EVENTS.unavailable, {
      ...ids,
      reason: 'unsupported',
    });
    return answer({ kind: 'unavailable', reason: 'unsupported' });
  }
  const speed = snapCloudSpeechSpeed(model, params.speed);
  const characters = cloudSpeechTextLength(params.text);

  // 3. The verified work owner. A refusal never falls back to personal.
  const ownership = verifyWorkOwner(
    { kind: 'claim', header: params.workOwner ?? 'personal' },
    await loadMemberships(caller.id),
  );
  if (ownership.status !== 'verified') {
    log.warn(VOICE_SPEECH_LOG_EVENTS.ownerRefused, {
      ...ids,
      status: ownership.status,
    });
    return refused({
      kind: 'permission_denied',
      message:
        ownership.status === 'refused'
          ? ownership.message
          : 'The work owner is not valid.',
    });
  }
  const owner = ownership.owner;
  const organization =
    owner.kind === 'organization'
      ? { id: owner.id, externalId: owner.externalId }
      : null;

  // 4. Organization model policy.
  if (await isModelBlockedForUser(caller.id, model.id, owner)) {
    log.info(VOICE_SPEECH_LOG_EVENTS.unavailable, {
      ...ids,
      reason: 'policy_blocked',
    });
    return answer({ kind: 'unavailable', reason: 'policy_blocked' });
  }

  // 5. Funding, before any gateway spend.
  const funding = await resolveFundingDecision({
    userId: caller.id,
    organization,
  });
  if (!funding.funded) {
    log.info(VOICE_SPEECH_LOG_EVENTS.unavailable, {
      ...ids,
      reason: 'unfunded',
    });
    return answer({ kind: 'unavailable', reason: 'unfunded' });
  }

  // 6. The hourly character budget, then the gateway. Characters stay
  // counted when the gateway fails, since the budget bounds gateway spend;
  // a request refused before the gateway is reached reserves none.
  const config = readSpeechGatewayConfig();
  if (config === null) {
    log.warn(VOICE_SPEECH_LOG_EVENTS.gatewayUnconfigured, ids);
    return refused({ kind: 'gateway_failed' });
  }
  const budget = voiceSpeechCharacterLimiter.reserve(limiterKey, characters);
  if (!budget.ok) {
    log.info(VOICE_SPEECH_LOG_EVENTS.refused, {
      ...ids,
      outcome: 'character_cap',
    });
    return refused({
      kind: 'rate_limited',
      retryAfterSeconds: budget.retryAfterSeconds,
    });
  }
  const started = Date.now();
  let audio: SpeechGatewayAudio;
  try {
    audio = await synthesizeWithGateway(config, {
      model,
      gatewayVoice: voice.gatewayVoice,
      text: params.text,
      speed,
    });
  } catch (error) {
    if (!(error instanceof SpeechGatewayError)) throw error;
    log.warn(VOICE_SPEECH_LOG_EVENTS.gatewayFailed, {
      ...ids,
      characters,
      failure: error.failure,
      gatewayAnswered: ANSWERED_FAILURES.has(error.failure),
      status: error.status,
      latencyMs: Date.now() - started,
    });
    return refused({ kind: 'gateway_failed' });
  }
  const latencyMs = Date.now() - started;

  // 7. The debit. A client that has gone away is still debited: the gateway
  // was paid.
  const usageRequestId = speechUsageRequestId({
    userId: caller.id,
    surface: params.surface,
    sessionId: params.sessionId,
    phraseId: params.phraseId,
    modelId: model.id,
    voiceId: voice.id,
    speed,
    text: params.text,
  });
  const costUsd = speechCostUsd(model, characters, audio.costUsd);
  if (costUsd === undefined) {
    // No price: never hand out unpriced speech.
    log.error(VOICE_SPEECH_LOG_EVENTS.unpriced, {
      ...ids,
      alert: true,
      modelId: model.id,
      usageRequestId,
      characters,
      gatewayGenerationId: audio.generationId,
    });
    return refused({ kind: 'internal' });
  }
  // 8. Debit outcomes: a replay charges nothing more and still answers the
  // audio; a ledger fault answers no audio, so a broken ledger cannot hand
  // out free speech. Usage debits overdraw like chat usage, so a balance
  // that emptied since step 5 is charged rather than refused.
  let idempotent: boolean;
  try {
    ({ idempotent } = await debitSpeech({
      userId: caller.id,
      fundingOrganizationId: funding.fundingOrganizationId,
      usageRequestId,
      costUsd,
      metadata: {
        modelVersion: model.id,
        voiceId: voice.id,
        characters,
        surface: params.surface,
        gatewayCostUsd: audio.costUsd,
        gatewayGenerationId: audio.generationId,
      },
    }));
  } catch (error) {
    log.error(VOICE_SPEECH_LOG_EVENTS.debitFailed, {
      ...ids,
      alert: true,
      modelId: model.id,
      usageRequestId,
      characters,
      costUsd,
      fundingOrganizationId: funding.fundingOrganizationId,
      gatewayGenerationId: audio.generationId,
      error,
    });
    return refused({ kind: 'internal' });
  }
  log.info(VOICE_SPEECH_LOG_EVENTS.synthesized, {
    ...ids,
    modelId: model.id,
    usageRequestId,
    costUsd,
    characters,
    latencyMs,
    idempotent,
    fundingOrganizationId: funding.fundingOrganizationId,
  });
  return answer({
    kind: 'audio',
    sampleRate: audio.sampleRate,
    pcm16Base64: audio.pcm16.toString('base64'),
    characters,
  });
}
