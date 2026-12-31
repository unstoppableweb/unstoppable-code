import { useMemo } from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { readWorkStartToolCall } from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';
import type { WorkCardFolds } from './work-card-stack';

export function useWorkStartRows(
  other: KeepsOwnRow | undefined,
  folds: WorkCardFolds,
): KeepsOwnRow | undefined {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  return useMemo(() => {
    if (!botsEnabled) return other;
    return (block) =>
      other?.(block) === true ||
      (!folds.guests.has(block.toolUseId) &&
        readWorkStartToolCall(
          block.toolName,
          block.input,
          block.result,
          brand.tools.namespace,
        ) !== null);
  }, [botsEnabled, other, folds]);
}
