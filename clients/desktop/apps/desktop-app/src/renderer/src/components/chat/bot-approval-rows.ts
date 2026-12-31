import { useMemo } from 'react';
import { readBotApprovalRefusal } from '@canopy/desktop-shared/lib/bot-approvals';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useDesktopBotModesEnabled } from '@/lib/bots/desktop-bot-mode';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';

export function useBotApprovalRowsEnabled(): boolean {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botModesEnabled = useDesktopBotModesEnabled();
  return botsEnabled && botModesEnabled;
}

export function botApprovalKeepsOwnRow(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow {
  return (block) =>
    other?.(block) === true ||
    readBotApprovalRefusal(block.toolName, block.result) !== null;
}

export function useBotApprovalRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  const enabled = useBotApprovalRowsEnabled();
  return useMemo(
    () => (enabled ? botApprovalKeepsOwnRow(other) : other),
    [enabled, other],
  );
}
