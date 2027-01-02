import { useMemo } from 'react';
import { readBotDecisionToolCall } from '@canopy/desktop-shared/lib/bot-decisions';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { readBotDecisionOpenToolCall } from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';

export function botDecisionKeepsOwnRow(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow {
  return (block) =>
    other?.(block) === true ||
    readBotDecisionToolCall(block.toolName, block.input, block.result) !== null;
}

export function openedDecisionKeepsOwnRow(
  other: KeepsOwnRow | undefined,
  trustedMcpNamespace: string,
): KeepsOwnRow {
  return (block) =>
    other?.(block) === true ||
    readBotDecisionOpenToolCall(
      block.toolName,
      block.input,
      block.result,
      trustedMcpNamespace,
    ) !== null;
}

export function useBotDecisionRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  const botModesEnabled = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key),
  );
  const botDecisionsEnabled = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key),
  );
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  return useMemo(() => {
    const withModes = botModesEnabled ? botDecisionKeepsOwnRow(other) : other;
    return botsEnabled && botDecisionsEnabled
      ? openedDecisionKeepsOwnRow(withModes, brand.tools.namespace)
      : withModes;
  }, [botModesEnabled, botDecisionsEnabled, botsEnabled, other]);
}
