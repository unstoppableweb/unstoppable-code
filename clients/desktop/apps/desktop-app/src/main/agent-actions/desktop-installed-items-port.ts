import {
  AgentPortError,
  type AgentActionCall,
  type AgentInstalledItemsPort,
} from '@canopy/agent-actions';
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
        return forceMcpRemovalThroughCore(request);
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
      if (call.host.authorizeInstalledItemUninstall) {
        const allowed = await call.host.authorizeInstalledItemUninstall(
          request,
          { toolUseId: call.toolUseId, signal: call.signal },
        );
        if (!allowed || call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Uninstall was not approved.',
          );
        await admission.validateCurrent();
        const { installedItemService } =
          await import('../installed-items/installed-item-service');
        return installedItemService.uninstall(
          { ...request, context },
          admission,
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
        const decision = await approval.check(
          { kind: 'tool', toolName: 'installed_items.uninstall' },
          {
            title: 'Uninstall installed item',
            description:
              request.target.kind === 'account-mcp'
                ? 'Remove this account connection and its sign-in for the account.'
                : request.target.kind === 'mcp-server'
                  ? 'Remove this device server, all its configurations and their sign-ins.'
                  : 'Remove this installed item and its saved selections.',
            details: {
              kind: 'tool',
              toolName: 'installed_items.uninstall',
              inputSummary: JSON.stringify(request.target),
            },
            toolUseId: call.toolUseId,
          },
        );
        if (decision.decision !== 'allow' || call.signal?.aborted)
          throw new AgentPortError(
            'authorization_conflict',
            'Uninstall was not approved.',
          );
        await admission.validateCurrent();
        const { installedItemService } =
          await import('../installed-items/installed-item-service');
        return installedItemService.uninstall(
          { ...request, context },
          admission,
        );
      } finally {
        call.signal?.removeEventListener('abort', cancel);
        approval.dispose();
      }
    },
  };
