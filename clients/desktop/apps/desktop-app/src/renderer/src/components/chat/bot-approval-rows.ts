import { useMemo } from 'react';
import { readBotApprovalRefusal } from '@canopy/desktop-shared/lib/bot-approvals';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useDesktopBotModesEnabled } from '@/lib/bots/desktop-bot-mode';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';

/** Whether "Waiting for you" rows show: Labs Bots and Bot modes both on (U11). */
export function useBotApprovalRowsEnabled(): boolean {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botModesEnabled = useDesktopBotModesEnabled();
  return botsEnabled && botModesEnabled;
}

/**
 * A held call's "Waiting for you" row (CAN-10159 U10) keeps its own row when
 * the turn folds and in the compact and recent looks, as a Decided row does,
 * so the person sees what waits without opening the turn. It reads a call
 * through the same check as the row (`readBotApprovalRefusal`).
 */
export function botApprovalKeepsOwnRow(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow {
  return (block) =>
    other?.(block) === true ||
    readBotApprovalRefusal(block.toolName, block.result) !== null;
}

/** The chat's rule with held calls added while the rows show. */
export function useBotApprovalRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  const enabled = useBotApprovalRowsEnabled();
  return useMemo(
    () => (enabled ? botApprovalKeepsOwnRow(other) : other),
    [enabled, other],
  );
}
