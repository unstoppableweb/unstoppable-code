import { SHELL_ALIAS_FILES } from '@canopy/core-runtime/node/script-actions/detection/aliases';
import { ScriptActionsError } from '@canopy/core-runtime/node/script-actions/service';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  isScriptActionsContext,
  isScriptActionsListRequest,
  isScriptActionsPinRequest,
  isScriptActionsReceiptRequest,
  isScriptActionsReviewRequest,
  isScriptActionsShortcutRequest,
  type ScriptActionsAddReceipt,
  type ScriptActionsResult,
  type ScriptActionsSnapshot,
} from '@canopy/protocol/script-actions';
import { getDaemonScriptActionsRoute } from '../canopy-runtime/daemon-script-actions-route';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  recordActiveScriptActionsContext,
  startScriptActionsLifecycle,
} from '../services/script-actions-host';
import {
  runScriptActionsResult,
  type ScriptActionsOperation,
} from '../services/script-actions-operations';
import { registerIpcHandler } from './register';

type ScriptActionsWireResult = ScriptActionsResult<
  ScriptActionsSnapshot | ScriptActionsAddReceipt | null
>;

const REMOTE_HIDDEN_ALIAS_SOURCES = new Set<string>(
  SHELL_ALIAS_FILES.flatMap((file) => [file, `~/${file}`]),
);

/**
 * Identifies personal shell alias action IDs (`JSON.stringify(['alias', file, name])`)
 * so Remote Control callers can never inspect or mutate host-wide personal aliases.
 */
export function isAliasActionId(id: string): boolean {
  try {
    const parsed: unknown = JSON.parse(id);
    return Array.isArray(parsed) && parsed[0] === 'alias';
  } catch {
    return false;
  }
}

/**
 * Strips personal shell aliases and alias-file diagnostics from a snapshot before
 * returning it to a Remote Control bridge caller (CAN-9910).
 */
export function stripAliasesForRemote(
  snapshot: ScriptActionsSnapshot,
): ScriptActionsSnapshot {
  const actions = snapshot.actions.filter((action) => action.kind !== 'alias');
  const diagnostics = snapshot.diagnostics.filter(
    (entry) =>
      !REMOTE_HIDDEN_ALIAS_SOURCES.has(entry.source) &&
      !entry.source.startsWith('~/'),
  );
  return {
    ...snapshot,
    actions,
    diagnostics,
    pendingCount: actions.filter((action) => action.status === 'pending')
      .length,
    shellAliasScanEnabled: false,
  };
}

/**
 * Refuses Remote Control callers from opting into host-wide shell alias scans
 * or mutating personal shell aliases, while allowing repository script review.
 */
export function assertRemoteScriptActionsRequestAllowed(
  operation: ScriptActionsOperation,
  request: unknown,
  isRemote: boolean,
): void {
  if (!isRemote) return;
  if (operation === 'enableShellAliasScan') {
    throw new ScriptActionsError(
      'unsupported',
      'Shell alias scanning can only be enabled from the desktop app.',
    );
  }
  if (
    operation === 'review' &&
    isScriptActionsReviewRequest(request) &&
    request.entries.some((entry) => isAliasActionId(entry.id))
  ) {
    throw new ScriptActionsError(
      'unsupported',
      'Personal shell aliases can only be managed from the desktop app.',
    );
  }
  if (
    (operation === 'setShortcut' &&
      isScriptActionsShortcutRequest(request) &&
      isAliasActionId(request.id)) ||
    (operation === 'setPinned' &&
      isScriptActionsPinRequest(request) &&
      isAliasActionId(request.id))
  ) {
    throw new ScriptActionsError(
      'unsupported',
      'Personal shell aliases can only be managed from the desktop app.',
    );
  }
}

const INVALID_PAYLOAD_RESULT: ScriptActionsWireResult = {
  ok: false,
  error: {
    code: 'invalid_payload',
    message: 'Invalid script action request.',
  },
};

const INVALID_TARGET_RESULT: ScriptActionsWireResult = {
  ok: false,
  error: {
    code: 'invalid_target',
    message: 'Script action target is unavailable.',
  },
};

async function authorizeTarget(
  dispatcher: DesktopCanopyDispatcher,
  resolveCaller: (event: IpcMainInvokeEvent) => CanopyCallerDescriptor,
  event: IpcMainInvokeEvent,
  input: { projectId: string; worktreeId?: string },
): Promise<CanopyCallerDescriptor | null> {
  try {
    const caller = resolveCaller(event);
    // Only human interface callers enter here; no agent tool can approve, opt in or execute.
    const workspace = await dispatcher.query(
      'core.workspace.get',
      { workspaceId: input.projectId },
      { caller },
    );
    if (workspace.kind !== 'git') throw new Error('Select a code workspace.');
    if (input.worktreeId !== undefined) {
      const worktree = await dispatcher.query(
        'core.worktree.get',
        {
          worktreeId: input.worktreeId,
          scope: { workspaceId: input.projectId },
        },
        { caller },
      );
      if (worktree.workspaceId !== input.projectId)
        throw new Error('Worktree is unavailable.');
    }
    return caller;
  } catch {
    return null;
  }
}

export function registerScriptActionsHandlers(
  dispatcher: DesktopCanopyDispatcher,
  resolveCaller: (event: IpcMainInvokeEvent) => CanopyCallerDescriptor,
): () => Promise<void> {
  const stopLifecycle = startScriptActionsLifecycle();

  async function runAuthorized<
    T extends { projectId: string; worktreeId?: string },
  >(
    operation: ScriptActionsOperation,
    event: IpcMainInvokeEvent,
    input: unknown,
    guard: (value: unknown) => value is T,
    execute: (
      validated: T,
      isRemote: boolean,
    ) => Promise<ScriptActionsSnapshot | ScriptActionsAddReceipt | null>,
  ): Promise<ScriptActionsWireResult> {
    if (!guard(input)) return INVALID_PAYLOAD_RESULT;
    const caller = await authorizeTarget(
      dispatcher,
      resolveCaller,
      event,
      input,
    );
    if (caller === null) {
      return INVALID_TARGET_RESULT;
    }
    const isRemote = remoteBridgeOfCaller(caller) !== null;
    return runScriptActionsResult(operation, () => execute(input, isRemote));
  }

  registerIpcHandler(IPC_CHANNELS.scriptActionsList, (event, input) =>
    runAuthorized(
      'list',
      event,
      input,
      isScriptActionsListRequest,
      async (req, isRemote) => {
        const snapshot = await getDaemonScriptActionsRoute().list(req);
        recordActiveScriptActionsContext({
          projectId: req.projectId,
          worktreeId: req.worktreeId,
        });
        return isRemote ? stripAliasesForRemote(snapshot) : snapshot;
      },
    ),
  );
  registerIpcHandler(IPC_CHANNELS.scriptActionsRescan, (event, input) =>
    runAuthorized(
      'rescan',
      event,
      input,
      isScriptActionsContext,
      async (req, isRemote) => {
        const snapshot = await getDaemonScriptActionsRoute().rescan(req);
        recordActiveScriptActionsContext(req);
        return isRemote ? stripAliasesForRemote(snapshot) : snapshot;
      },
    ),
  );
  registerIpcHandler(IPC_CHANNELS.scriptActionsReview, (event, input) =>
    runAuthorized(
      'review',
      event,
      input,
      isScriptActionsReviewRequest,
      async (req, isRemote) => {
        assertRemoteScriptActionsRequestAllowed('review', req, isRemote);
        const snapshot = await getDaemonScriptActionsRoute().review(req);
        return isRemote ? stripAliasesForRemote(snapshot) : snapshot;
      },
    ),
  );
  registerIpcHandler(IPC_CHANNELS.scriptActionsSetShortcut, (event, input) =>
    runAuthorized(
      'setShortcut',
      event,
      input,
      isScriptActionsShortcutRequest,
      async (req, isRemote) => {
        assertRemoteScriptActionsRequestAllowed('setShortcut', req, isRemote);
        const snapshot = await getDaemonScriptActionsRoute().setShortcut(req);
        return isRemote ? stripAliasesForRemote(snapshot) : snapshot;
      },
    ),
  );
  registerIpcHandler(IPC_CHANNELS.scriptActionsSetPinned, (event, input) =>
    runAuthorized(
      'setPinned',
      event,
      input,
      isScriptActionsPinRequest,
      async (req, isRemote) => {
        assertRemoteScriptActionsRequestAllowed('setPinned', req, isRemote);
        const snapshot = await getDaemonScriptActionsRoute().setPinned(req);
        return isRemote ? stripAliasesForRemote(snapshot) : snapshot;
      },
    ),
  );
  registerIpcHandler(
    IPC_CHANNELS.scriptActionsEnableShellAliasScan,
    (event, input) =>
      runAuthorized(
        'enableShellAliasScan',
        event,
        input,
        isScriptActionsContext,
        async (req, isRemote) => {
          assertRemoteScriptActionsRequestAllowed(
            'enableShellAliasScan',
            req,
            isRemote,
          );
          return getDaemonScriptActionsRoute().enableShellAliasScan(req);
        },
      ),
  );
  registerIpcHandler(IPC_CHANNELS.scriptActionsReceipt, (event, input) =>
    runAuthorized(
      'receipt',
      event,
      input,
      isScriptActionsReceiptRequest,
      (req) => getDaemonScriptActionsRoute().receipt(req),
    ),
  );
  return () => {
    stopLifecycle();
    return Promise.resolve();
  };
}
