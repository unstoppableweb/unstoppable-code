import {
  AgentPortError,
  type AgentActionCall,
  type AgentInstalledItemsPort,
} from '@canopy/agent-actions';
import type {
  InstalledItemMutationResult,
  InstalledItemUninstallTarget,
  UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import {
  harnessInstallItemKey,
  type ItemHarnessCompanion,
} from '@canopy/protocol/plugins';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import {
  installedItemMutationAdmission,
  withVerifiedInstalledItemScope,
} from '../installed-items/installed-item-admission';
import type { InstalledItemMutationAdmission } from '../installed-items/installed-item-status-service';
import {
  isSameProjectOwner,
  resolveProjectSavedOwner,
} from '../lib/project-owner';

type InstalledItemCall = AgentActionCall<CanopyInjectedToolRuntime>;

async function resolveTrustedInstalledItemScope(
  call: InstalledItemCall,
): Promise<WorkspaceContext> {
  if (!call.scope)
    throw new AgentPortError(
      'owner_context_unavailable',
      'The calling project owner could not be verified.',
    );
  const owner = await resolveProjectSavedOwner({
    projectId: call.scope.workspaceId,
    worktreeId: call.scope.worktreeId,
  });
  if (owner.kind === 'none' || owner.kind === 'unknown')
    throw new AgentPortError(
      'owner_context_unavailable',
      'The calling project owner could not be verified.',
    );
  return owner;
}

async function assertTrustedInstalledItemScope(
  call: InstalledItemCall,
  expected: WorkspaceContext,
): Promise<void> {
  const current = await resolveTrustedInstalledItemScope(call);
  if (!isSameProjectOwner(current, expected))
    throw new AgentPortError(
      'authorization_conflict',
      'The calling project owner changed during the installed-item operation.',
    );
}

async function trustedInstalledItemAdmission(call: InstalledItemCall): Promise<{
  context: WorkspaceContext;
  admission: InstalledItemMutationAdmission;
}> {
  const context = await resolveTrustedInstalledItemScope(call);
  const base = await installedItemMutationAdmission(context);
  const admission: InstalledItemMutationAdmission = {
    requestedScope: context,
    async validateCurrent(): Promise<void> {
      await base.validateCurrent();
      await assertTrustedInstalledItemScope(call, context);
    },
  };
  await admission.validateCurrent();
  return { context, admission };
}

/**
 * The linked copies a plugin's uninstall removes, for its approval
 * (CAN-9864). Unknown copies fail the action before any prompt: the approval
 * could not name what the uninstall removes.
 */
async function uninstallLinkedCopies(
  target: InstalledItemUninstallTarget,
): Promise<readonly ItemHarnessCompanion[]> {
  if (target.kind !== 'plugin') return [];
  const { linkedCopiesForUninstall } =
    await import('../plugins/harness-install-runtime');
  const copies = await linkedCopiesForUninstall(target);
  if (copies === undefined)
    throw new AgentPortError(
      'execution_failed',
      "Couldn't read which copies this uninstall removes, so nothing was removed. Try again.",
      true,
    );
  return copies;
}

/**
 * The `companions` an approved uninstall sends, read again right before the
 * write: only copies the approval named. A copy the approval did not name
 * refuses the whole uninstall so the agent asks again; copies gone since
 * are simply not sent. Main still removes only copies the item links
 * (CAN-9832).
 */
async function approvedCompanions(
  target: InstalledItemUninstallTarget,
  approved: readonly ItemHarnessCompanion[],
): Promise<Pick<UninstallInstalledItemRequest, 'companions'>> {
  if (target.kind !== 'plugin') return {};
  const named = new Set(
    approved.map((copy) => harnessInstallItemKey(copy.item)),
  );
  const current = await uninstallLinkedCopies(target);
  if (current.some((copy) => !named.has(harnessInstallItemKey(copy.item))))
    throw new AgentPortError(
      'authorization_conflict',
      'The copies this uninstall removes changed after approval, so nothing was removed. Ask again.',
      true,
    );
  return current.length > 0
    ? { companions: current.map((copy) => ({ ...copy.item })) }
    : {};
}

function assertUninstallNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw new AgentPortError(
      'authorization_conflict',
      'The uninstall was cancelled, so nothing was removed.',
    );
}

/**
 * The admission an approved uninstall writes under: a cancelled action cannot
 * enter the mutation slot (CAN-9864). Only the first check, at slot entry and
 * before any write, reads the signal; later checks run mid-removal, where a
 * stop must not leave the item half removed.
 */
function uninstallAdmission(
  admission: InstalledItemMutationAdmission,
  signal: AbortSignal | undefined,
): InstalledItemMutationAdmission {
  let started = false;
  return {
    requestedScope: admission.requestedScope,
    async validateCurrent(): Promise<void> {
      if (!started) assertUninstallNotCancelled(signal);
      await admission.validateCurrent();
      started = true;
    },
  };
}

/**
 * Runs an approved uninstall of the canonical `target`: the copies are read
 * again and checked against the approval, and the action is refused if it
 * was cancelled during that read or before the slot admits it.
 */
async function uninstallApproved(
  target: InstalledItemUninstallTarget,
  approvedCopies: readonly ItemHarnessCompanion[],
  context: WorkspaceContext,
  admission: InstalledItemMutationAdmission,
  signal: AbortSignal | undefined,
): Promise<InstalledItemMutationResult> {
  assertUninstallNotCancelled(signal);
  await admission.validateCurrent();
  const companions = await approvedCompanions(target, approvedCopies);
  assertUninstallNotCancelled(signal);
  const { installedItemService } =
    await import('../installed-items/installed-item-service');
  return installedItemService.uninstall(
    { target, ...companions, context },
    uninstallAdmission(admission, signal),
  );
}

export const desktopInstalledItemsPort: AgentInstalledItemsPort<CanopyInjectedToolRuntime> =
  {
    async listMcpRemovals() {
      const { listMcpRemovalCandidatesThroughCore } =
        await import('../canopy-runtime/mcp-removal-dispatch');
      return listMcpRemovalCandidatesThroughCore();
    },
    async inspectMcpRemoval(request) {
      const { inspectMcpRemovalThroughCore } =
        await import('../canopy-runtime/mcp-removal-dispatch');
      return inspectMcpRemovalThroughCore(request);
    },
    async forceMcpRemoval(request, call) {
      if (call.host.authorizeForcedMcpRemoval) {
        const allowed = await call.host.authorizeForcedMcpRemoval(request, {
          toolUseId: call.toolUseId,
          signal: call.signal,
        });
        if (!allowed || call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Device MCP removal was not approved.',
          );
        const { forceMcpRemovalThroughCore } =
          await import('../canopy-runtime/mcp-removal-dispatch');
        if (call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Device MCP removal was not approved.',
          );
        return forceMcpRemovalThroughCore(request);
      }
      const runtime = call.host.worktreeActionRuntime;
      if (!runtime || !call.scope || call.signal?.aborted)
        throw new AgentPortError(
          'surface_unavailable',
          'Device MCP removal requires a live calling chat and an approval surface.',
        );
      const { createApprovalSession } =
        await import('../approvals/approval-service');
      const { getDataDir } = await import('../lib/paths');
      const approval = createApprovalSession({
        sessionKey: `mcp-evidence-remove:${call.toolUseId ?? call.scope.chatId}`,
        projectId: call.scope.workspaceId,
        worktreeId: call.scope.worktreeId,
        chatId: call.scope.chatId,
        provider: 'claude',
        workspaceRoot:
          'cwd' in runtime && typeof runtime.cwd === 'string'
            ? runtime.cwd
            : getDataDir(),
        // Hosts without a current session handle cannot inherit a broader workspace mode.
        mode: 'ask',
        sessionRules: [],
        getWindow: runtime.getWindow,
      });
      const cancel = (): void => approval.dispose();
      call.signal?.addEventListener('abort', cancel, { once: true });
      try {
        const decision = await approval.check(
          { kind: 'tool', toolName: 'installed_items.force_mcp_removal' },
          {
            title: 'Remove device MCP server and keep evidence',
            description: request.finishUninstall
              ? 'Resume this exact saved device removal and reconcile its saved workspace and chat references. Account connections are never removed.'
              : 'Preserve this exact device server as private evidence, clear its sign-ins and remove only its own index row. A damaged index remains unresolved.',
            details: {
              kind: 'tool',
              toolName: 'installed_items.force_mcp_removal',
              inputSummary: JSON.stringify(request),
            },
            toolUseId: call.toolUseId,
          },
        );
        if (decision.decision !== 'allow' || call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Device MCP removal was not approved.',
          );
        const { forceMcpRemovalThroughCore } =
          await import('../canopy-runtime/mcp-removal-dispatch');
        if (call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Device MCP removal was not approved.',
          );
        return await forceMcpRemovalThroughCore(request);
      } finally {
        call.signal?.removeEventListener('abort', cancel);
        approval.dispose();
      }
    },
    async listStatus(call) {
      const context = await resolveTrustedInstalledItemScope(call);
      return withVerifiedInstalledItemScope(
        context,
        undefined,
        undefined,
        async () => {
          await assertTrustedInstalledItemScope(call, context);
          const { installedItemService } =
            await import('../installed-items/installed-item-service');
          const result = await installedItemService.listStatus(context);
          await assertTrustedInstalledItemScope(call, context);
          return result;
        },
      );
    },
    async setStatus(request, call) {
      const { context, admission } = await trustedInstalledItemAdmission(call);
      const { installedItemService } =
        await import('../installed-items/installed-item-service');
      return installedItemService.setStatus({ ...request, context }, admission);
    },
    async uninstall(request, call) {
      const { context, admission } = await trustedInstalledItemAdmission(call);
      // One target for the prompt, the copy lookup and the write: a plugin's
      // marketplace alias resolved as the uninstall itself resolves it.
      const { canonicalUninstallTarget } =
        await import('../installed-items/installed-item-service');
      const target = await canonicalUninstallTarget(request.target).catch(
        (): never => {
          throw new AgentPortError(
            'execution_failed',
            "Couldn't read which copies this uninstall removes, so nothing was removed. Try again.",
            true,
          );
        },
      );
      // The approval names every linked copy the uninstall sends (CAN-9864).
      const copies = await uninstallLinkedCopies(target);
      assertUninstallNotCancelled(call.signal);
      const approvalRequest = { target, copies };
      if (call.host.authorizeInstalledItemUninstall) {
        const allowed = await call.host.authorizeInstalledItemUninstall(
          approvalRequest,
          { toolUseId: call.toolUseId, signal: call.signal },
        );
        if (!allowed || call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Uninstall was not approved.',
          );
        return uninstallApproved(
          target,
          copies,
          context,
          admission,
          call.signal,
        );
      }
      const runtime = call.host.worktreeActionRuntime;
      if (!runtime || !call.scope || call.signal?.aborted)
        throw new AgentPortError(
          'surface_unavailable',
          'Uninstall requires a live calling chat and an approval surface.',
        );
      const { createApprovalSession } =
        await import('../approvals/approval-service');
      const { getDataDir } = await import('../lib/paths');
      const approval = createApprovalSession({
        sessionKey: `installed-item-uninstall:${call.toolUseId ?? call.scope.chatId}`,
        projectId: call.scope.workspaceId,
        worktreeId: call.scope.worktreeId,
        chatId: call.scope.chatId,
        provider: 'claude',
        workspaceRoot:
          'cwd' in runtime && typeof runtime.cwd === 'string'
            ? runtime.cwd
            : getDataDir(),
        // Hosts without a current session handle cannot inherit a broader workspace mode.
        mode: 'ask',
        sessionRules: [],
        getWindow: runtime.getWindow,
      });
      const cancel = (): void => approval.dispose();
      call.signal?.addEventListener('abort', cancel, { once: true });
      try {
        const { installedItemUninstallApproval, installedItemUninstallCheck } =
          await import('../installed-items/installed-item-approval');
        const decision = await approval.check(
          installedItemUninstallCheck(approvalRequest),
          installedItemUninstallApproval(approvalRequest, call.toolUseId),
        );
        if (decision.decision !== 'allow' || call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Uninstall was not approved.',
          );
        return await uninstallApproved(
          target,
          copies,
          context,
          admission,
          call.signal,
        );
      } finally {
        call.signal?.removeEventListener('abort', cancel);
        approval.dispose();
      }
    },
  };
