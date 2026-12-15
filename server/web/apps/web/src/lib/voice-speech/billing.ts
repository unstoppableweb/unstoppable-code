import 'server-only';
import { createHash } from 'node:crypto';
import type {
  CloudSpeechModel,
  VoiceSpeechSurface,
} from '@canopy/protocol/canopy-core';
import { AI_CREDIT_USD_PER_CREDIT } from '@/lib/billing/catalog';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import { creditsFromUsd } from '@/lib/billing/ledger-service';

/** Ledger `reason` for a cloud speech debit; labelled "Voice". */
export const SPEECH_SYNTHESIS_REASON = 'speech_synthesis';

export interface SpeechUsageKeyInput {
  readonly userId: number;
  readonly surface: VoiceSpeechSurface;
  readonly sessionId: string;
  readonly phraseId: string;
  readonly modelId: string;
  readonly voiceId: string;
  /** The snapped speed the gateway ran at. */
  readonly speed: number;
  readonly text: string;
}

/**
 * The debit's idempotency key. It covers everything that changes what the
 * gateway produced, so a client cannot reuse one key for different text and
 * pay once, while an exact repeat charges once. The array encoding keeps
 * field boundaries unambiguous. `tts:` plus 43 base64url characters is 47,
 * and 62 with the longest `:org:<id>` split suffix, inside the ledger's
 * 64-character column.
 */
export function speechUsageRequestId(input: SpeechUsageKeyInput): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        input.userId,
        input.surface,
        input.sessionId,
        input.phraseId,
        input.modelId,
        input.voiceId,
        input.speed,
        input.text,
      ]),
    )
    .digest('base64url');
  return `tts:${digest}`;
}

/**
 * The request's price in USD: the gateway's reported cost, or the catalog's
 * per-character price when the gateway reports none. A reported cost that
 * is not a positive number counts as none. `undefined` when neither is
 * known, so the request is never priced by a guess.
 */
export function speechCostUsd(
  model: CloudSpeechModel,
  characters: number,
  gatewayCostUsd: number | undefined,
): number | undefined {
  if (
    gatewayCostUsd !== undefined &&
    Number.isFinite(gatewayCostUsd) &&
    gatewayCostUsd > 0
  )
    return gatewayCostUsd;
  return model.usdPerCharacter === null
    ? undefined
    : characters * model.usdPerCharacter;
}

export interface SpeechDebitInput {
  readonly userId: number;
  readonly fundingOrganizationId: number | null;
  readonly usageRequestId: string;
  readonly costUsd: number;
  readonly metadata: {
    readonly modelVersion: string;
    readonly voiceId: string;
    readonly characters: number;
    readonly surface: VoiceSpeechSurface;
    readonly gatewayCostUsd: number | undefined;
    readonly gatewayGenerationId: string | undefined;
  };
}

/**
 * Debit the phrase like chat usage: the personal wallet first, then the
 * verified work owner's pool. Usage debits may overdraw, as chat usage does,
 * since the funding check ran before the gateway call; the ledger rounds to
 * its six-decimal credit scale. `replayable` records the funding plan so two
 * identical requests at once settle one plan.
 */
export async function debitSpeech(
  input: SpeechDebitInput,
): Promise<{ idempotent: boolean }> {
  const result = await debitWithOrgFallback({
    owner: { userId: input.userId },
    fundingOrganizationId: input.fundingOrganizationId,
    amountCredits: creditsFromUsd(input.costUsd),
    reason: SPEECH_SYNTHESIS_REASON,
    usageRequestId: input.usageRequestId,
    replayable: true,
    metadata: {
      modelVersion: input.metadata.modelVersion,
      voiceId: input.metadata.voiceId,
      characters: input.metadata.characters,
      surface: input.metadata.surface,
      ...(input.metadata.gatewayCostUsd === undefined
        ? {}
        : { gatewayCostUsd: input.metadata.gatewayCostUsd }),
      ...(input.metadata.gatewayGenerationId === undefined
        ? {}
        : { gatewayGenerationId: input.metadata.gatewayGenerationId }),
      usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
    },
  });
  return { idempotent: result.idempotent };
}
