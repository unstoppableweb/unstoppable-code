import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import type {
  McpServerDataView,
  RewriteMcpServerRefsResponse,
} from '@canopy/execution-engine/types/mcp-servers';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

export interface McpRewriteFailure {
  readonly error: AppError;
  readonly reloadFirst: boolean;
}

/** Undefined on a lookup miss, which never permits another move. */
export function readMcpRewriteFailure(
  cause: unknown,
): McpRewriteFailure | undefined {
  const failure = resolveIpcOperationFailure(cause);
  if (!failure) return undefined;
  const resolved = resolveClientAppError(cause);
  if (resolved === cause) return undefined;
  const error = toAppError(resolved);
  if (!error) return undefined;
  return {
    error,
    reloadFirst: failure.retry.kind === 'never' || failure.effects !== 'none',
  };
}

/** A paired window gets the app error code but never the operation code. */
function isUnconfirmedMcpRetirement(cause: unknown): boolean {
  const failure = resolveIpcOperationFailure(cause);
  if (failure?.effects !== 'unknown') return false;
  return (
    failure.code === 'core.catalog.mcpServer.retirementFailed' ||
    toAppError(resolveClientAppError(cause))?.code ===
      'external.mcp_server_retirement_incomplete'
  );
}

export type McpRetireReply =
  | {
      readonly kind: 'answered';
      readonly retired: 'removed' | 'changed' | undefined;
      /** An earlier reply was unconfirmed, or this is a Try again. */
      readonly resent: boolean;
    }
  /** References may have moved; re-sending the same request finishes it. */
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'failed'; readonly cause: unknown };

/**
 * Sends a retire. After an unconfirmed reply main finishes from its recorded
 * entry, so the same request goes once more (q-24, CAN-10706); once
 * unconfirmed, any later failure leaves it so. Main's reply is the only
 * authority on the retire.
 */
export async function sendMcpRetire(
  send: () => Promise<RewriteMcpServerRefsResponse>,
  unconfirmed: boolean,
): Promise<McpRetireReply> {
  let resent = unconfirmed;
  for (let sends = unconfirmed ? 1 : 2; sends > 0; sends -= 1) {
    try {
      return { kind: 'answered', retired: (await send()).retired, resent };
    } catch (cause) {
      resent ||= isUnconfirmedMcpRetirement(cause);
      if (!resent) return { kind: 'failed', cause };
      // The move shows fixed copy for it, so the cause is recorded here.
      reportClientAppError(cause);
    }
  }
  return { kind: 'unconfirmed' };
}

/**
 * A device server, `gone`, or undefined when unsure. Main's load rejection is
 * untyped, so a missing server and an outage look alike: only an index read
 * that no longer lists it proves it gone. Synthetic account rows can share a
 * device id (their catalog key), so only device rows count.
 */
export async function loadMcpServerUnlessGone(
  serverId: string,
): Promise<McpServerDataView | 'gone' | undefined> {
  try {
    return (await window.mcpServers.loadServer(serverId)).server;
  } catch (loadFailure) {
    try {
      const { servers } = await window.mcpServers.loadIndex();
      const listed = flattenMcpServerRows(servers).some(
        (row) => row.accountConnection === undefined && row.id === serverId,
      );
      if (!listed) return 'gone';
    } catch (indexFailure) {
      reportClientAppError(indexFailure);
    }
    reportClientAppError(loadFailure);
    return undefined;
  }
}

export interface McpRewriteFailureScreen {
  readonly showTyped: (error: AppError) => void;
  readonly showUntyped: () => void;
  readonly reload: () => Promise<void>;
}

/** A failed reload is reported and leaves the typed failure shown. */
export async function presentMcpRewriteFailure(
  cause: unknown,
  screen: McpRewriteFailureScreen,
): Promise<void> {
  const typed = readMcpRewriteFailure(cause);
  if (!typed) {
    screen.showUntyped();
    return;
  }
  screen.showTyped(typed.error);
  if (!typed.reloadFirst) return;
  try {
    await screen.reload();
  } catch (reloadFailure) {
    reportClientAppError(reloadFailure);
  }
}
