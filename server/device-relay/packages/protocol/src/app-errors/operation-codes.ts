/**
 * Daemon operation codes that present as a catalog entry (CAN-8603). Copy
 * stays in the catalog; this table only routes a wire code to it, as
 * `createCanopyProxyAppError` does for proxy codes. Wire codes keep their
 * names. Imported by Electron main only, so the renderer never loads it.
 */
import type { AppErrorCode } from './catalog';
import type { IpcOperationFailure } from './ipc-rejection';
import type { CanopyErrorKind } from '../canopy-core/errors';
import type { McpRefRewriteCode } from '../canopy-core/core/catalog-mcp-ref-rewrite';

export interface OperationCodePresentation {
  /** The payload status the code is emitted with. */
  readonly status: CanopyErrorKind;
  /** `none` only when the code proves nothing changed; the failure must claim it too. */
  readonly effects: 'none' | 'unknown';
  /** The conservative default directive; a failure carrying another one misses. */
  readonly retry: 'never';
  readonly appErrorCode: AppErrorCode;
}

type McpRefRewriteOperationCode = `core.catalog.mcpServer.${McpRefRewriteCode}`;

const MCP_REF_REWRITE_PRESENTATIONS: Readonly<
  Record<McpRefRewriteOperationCode, OperationCodePresentation>
> = Object.freeze({
  // Only our renderer builds the request, so its code alone is not evidence
  // of user-correctable input.
  'core.catalog.mcpServer.invalidRef': {
    status: 'invalid_argument',
    effects: 'none',
    retry: 'never',
    appErrorCode: 'app.unexpected',
  },
  'core.catalog.mcpServer.retireNotRewritten': {
    status: 'invalid_argument',
    effects: 'none',
    retry: 'never',
    appErrorCode: 'app.unexpected',
  },
  'core.catalog.mcpServer.removalRefused': {
    status: 'invalid_argument',
    effects: 'none',
    retry: 'never',
    appErrorCode: 'external.mcp_server_removal_refused',
  },
  // ENOSPC also folds in here rather than into disk-full copy: the move is
  // what the person must check.
  'core.catalog.mcpServer.rewriteIncomplete': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_refs_move_incomplete',
  },
  'core.catalog.mcpServer.rewriteFailed': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_refs_move_incomplete',
  },
  'core.catalog.mcpServer.retirementFailed': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_server_retirement_incomplete',
  },
});

export const OPERATION_CODE_PRESENTATIONS: ReadonlyMap<
  string,
  OperationCodePresentation
> = new Map(Object.entries(MCP_REF_REWRITE_PRESENTATIONS));

/**
 * The catalog entry for a daemon failure, decided by its operation code,
 * status, retry directive and effects claim only: never its message or kind
 * alone. A miss leaves the caller's default (`app.unexpected`).
 */
export function operationFailurePresentation(
  failure: Pick<IpcOperationFailure, 'status' | 'code' | 'retry' | 'effects'>,
): OperationCodePresentation | undefined {
  if (failure.code === undefined) return undefined;
  const entry = OPERATION_CODE_PRESENTATIONS.get(failure.code);
  if (
    entry === undefined ||
    entry.status !== failure.status ||
    entry.retry !== failure.retry.kind ||
    (entry.effects === 'none' && failure.effects !== 'none')
  )
    return undefined;
  return entry;
}
