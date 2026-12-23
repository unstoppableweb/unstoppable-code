import {
  isScriptActionsListRequest,
  isScriptActionsContext,
  isScriptActionsReviewRequest,
  isScriptActionsShortcutRequest,
  isScriptActionsPinRequest,
  isScriptActionsReceiptRequest,
  isScriptActionsSnapshot,
  isScriptActionsAddReceipt,
  type ScriptActionsContext,
  type ScriptActionsListRequest,
  type ScriptActionsReviewRequest,
  type ScriptActionsShortcutRequest,
  type ScriptActionsPinRequest,
  type ScriptActionsReceiptRequest,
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

export interface ScriptActionsOperationsTarget {
  list(request: ScriptActionsListRequest): Promise<ScriptActionsSnapshot>;
  rescan(request: ScriptActionsContext): Promise<ScriptActionsSnapshot>;
  review(request: ScriptActionsReviewRequest): Promise<ScriptActionsSnapshot>;
  setShortcut(
    request: ScriptActionsShortcutRequest,
  ): Promise<ScriptActionsSnapshot>;
  setPinned(request: ScriptActionsPinRequest): Promise<ScriptActionsSnapshot>;
  enableShellAliasScan(
    request: ScriptActionsContext,
  ): Promise<ScriptActionsSnapshot>;
  receipt(
    request: ScriptActionsReceiptRequest,
  ): Promise<ScriptActionsAddReceipt | null>;
}

export function validScriptActionsRequest(
  operation: ScriptActionsOperation,
  input: unknown,
): boolean {
  switch (operation) {
    case 'list':
      return isScriptActionsListRequest(input);
    case 'rescan':
    case 'enableShellAliasScan':
      return isScriptActionsContext(input);
    case 'review':
      return isScriptActionsReviewRequest(input);
    case 'setShortcut':
      return isScriptActionsShortcutRequest(input);
    case 'setPinned':
      return isScriptActionsPinRequest(input);
    case 'receipt':
      return isScriptActionsReceiptRequest(input);
  }
}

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

export async function dispatchScriptActionsOperation(
  target: ScriptActionsOperationsTarget,
  operation: ScriptActionsOperation,
  input: unknown,
): Promise<
  ScriptActionsResult<ScriptActionsSnapshot | ScriptActionsAddReceipt | null>
> {
  return runScriptActionsResult<
    ScriptActionsSnapshot | ScriptActionsAddReceipt | null
  >(operation, () => {
    if (operation === 'list' && isScriptActionsListRequest(input))
      return target.list(input);
    if (operation === 'rescan' && isScriptActionsContext(input))
      return target.rescan(input);
    if (operation === 'review' && isScriptActionsReviewRequest(input))
      return target.review(input);
    if (operation === 'setShortcut' && isScriptActionsShortcutRequest(input))
      return target.setShortcut(input);
    if (operation === 'setPinned' && isScriptActionsPinRequest(input))
      return target.setPinned(input);
    if (operation === 'enableShellAliasScan' && isScriptActionsContext(input))
      return target.enableShellAliasScan(input);
    if (operation === 'receipt' && isScriptActionsReceiptRequest(input))
      return target.receipt(input);
    throw new ScriptActionsError(
      'invalid_payload',
      'Invalid script action request.',
    );
  });
}
