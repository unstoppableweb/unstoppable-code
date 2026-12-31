import { useMemo } from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { readWorkStartToolCall } from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';
import type { WorkCardFolds } from './work-card-stack';

/**
 * Keeps a call that started a Task, chat, worktree or workflow run on its
 * own row when its turn folds, so its work card stays where the Bot started
 * the work. A call folded into another card of its turn (`folds.guests`,
 * CAN-10391) shows no card, so it folds into the steps like any other call.
 * Composes with the chat's other rule (Bot proposals).
 */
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
