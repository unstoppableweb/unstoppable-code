import { useMemo } from 'react';
import { readToolAuthRecoveryFailures } from './tool-auth-recovery';
import type { KeepsOwnRow } from './tool-step-groups';

function claudeLoginKeepsOwnRow(other: KeepsOwnRow | undefined): KeepsOwnRow {
  return (block) =>
    other?.(block) === true ||
    readToolAuthRecoveryFailures(block.toolName, block.result).some(
      ({ recovery }) => recovery.kind === 'claude_mcp',
    );
}

export function useClaudeLoginRows(
  isLastTurn: boolean,
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  return useMemo(
    () => (isLastTurn ? claudeLoginKeepsOwnRow(other) : other),
    [isLastTurn, other],
  );
}
