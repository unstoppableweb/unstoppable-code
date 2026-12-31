import 'server-only';
import { createHash } from 'node:crypto';
import type {
  CloudSpeechModel,
  VoiceSpeechSurface,
} from '@canopy/protocol/canopy-core';
import { AI_CREDIT_USD_PER_CREDIT } from '@/lib/billing/catalog';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import { creditsFromUsd } from '@/lib/billing/ledger-service';

export const SPEECH_SYNTHESIS_REASON = 'speech_synthesis';

export interface SpeechUsageKeyInput {
  readonly userId: number;
  readonly surface: VoiceSpeechSurface;
  readonly sessionId: string;
  readonly phraseId: string;
  readonly modelId: string;
  readonly voiceId: string;
  readonly speed: number;
  readonly text: string;
}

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
