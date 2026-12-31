import type { CodexContextWindowSetting } from '@canopy/protocol/agent-model-config';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { TypedSteerAppliedSettings } from './types';

/**
 * A Codex turn's applied settings from its per-turn reads (CAN-10286). The
 * thinking level and AI Credits route must be known; the service tier and the
 * thread's context window are carried as read, since an absent tier is a
 * real value the typed steer compares.
 */
export function appliedCodexTurnSettings(reads: {
  readonly thinkingLevel: ThinkingLevel | undefined;
  readonly aiCreditsRouted: boolean | undefined;
  readonly serviceTier: string | undefined;
  readonly contextWindow: CodexContextWindowSetting | undefined;
}): TypedSteerAppliedSettings | undefined {
  if (reads.thinkingLevel === undefined || reads.aiCreditsRouted === undefined)
    return undefined;
  return {
    provider: 'codex',
    thinkingLevel: reads.thinkingLevel,
    aiCreditsRouted: reads.aiCreditsRouted,
    ...(reads.serviceTier !== undefined
      ? { serviceTier: reads.serviceTier }
      : {}),
    ...(reads.contextWindow !== undefined
      ? { contextWindow: reads.contextWindow }
      : {}),
  };
}
