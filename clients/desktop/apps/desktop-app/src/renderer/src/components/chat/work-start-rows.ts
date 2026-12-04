import { useMemo } from 'react';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { readWorkStartToolCall } from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';

/**
 * Keeps a call that started a Task, chat, worktree or workflow run on its
 * own row when its turn folds, so its work card stays where the Bot started
 * the work. Composes with the chat's other rule (Bot proposals).
 */
export function useWorkStartRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  return useMemo(() => {
    if (!botsEnabled) return other;
    return (block) =>
      other?.(block) === true ||
      readWorkStartToolCall(
        block.toolName,
        block.input,
        block.result,
        brand.tools.namespace,
      ) !== null;
  }, [botsEnabled, other]);
}
