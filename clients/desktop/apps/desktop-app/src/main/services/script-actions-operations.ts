import {
  isScriptActionsSnapshot,
  isScriptActionsAddReceipt,
  type ScriptActionsSnapshot,
  type ScriptActionsAddReceipt,
  type ScriptActionsResult,
} from '@canopy/protocol/script-actions';
import { ScriptActionsError } from '@canopy/core-runtime/node/script-actions/service';

export type ScriptActionsOperation =
  | 'list'
  | 'rescan'
  | 'review'
  | 'setShortcut'
  | 'setPinned'
  | 'enableShellAliasScan'
  | 'receipt';

export async function runScriptActionsResult<
  T extends ScriptActionsSnapshot | ScriptActionsAddReceipt | null,
>(
  operation: ScriptActionsOperation,
  execute: () => Promise<T>,
): Promise<ScriptActionsResult<T>> {
  try {
    const result = await execute();
    if (
      operation === 'receipt'
        ? result !== null && !isScriptActionsAddReceipt(result)
        : !isScriptActionsSnapshot(result)
    ) {
      throw new ScriptActionsError(
        'invalid_payload',
        'Invalid script action response.',
      );
    }
    return { ok: true, value: result };
  } catch (error) {
    if (error instanceof ScriptActionsError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    return {
      ok: false,
      error: {
        code: 'invalid_target',
        message: 'Script action target is unavailable.',
      },
    };
  }
}
