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
import {
  CoreWorkspaceRecordsWorkspaceIdSchema,
  type CatalogMcpServerDeleteProjectOwner,
} from '@canopy/protocol/canopy-core';
import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import type { ApprovalCheckDisplay } from '../approvals/approval-service';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { createCallingTurnStopper } from './desktop-calling-turn-stop';
import {
  installedItemMutationAdmission,
  withVerifiedInstalledItemScope,
} from '../installed-items/installed-item-admission';
import type { InstalledItemMutationAdmission } from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
import {
  isSameProjectOwner,
  resolveProjectOwnerManifestId,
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

async function projectOwnerFence(
  call: InstalledItemCall,
  owner: WorkspaceContext,
): Promise<CatalogMcpServerDeleteProjectOwner | undefined> {
  if (!call.scope) return undefined;
  const projectId = await resolveProjectOwnerManifestId({
    projectId: call.scope.workspaceId,
    worktreeId: call.scope.worktreeId,
  });
  if (
    projectId === undefined ||
    !CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(projectId).success
  )
    return undefined;
  return {
    projectId,
    owner:
      owner.kind === 'organization'
        ? { kind: 'organization', organizationId: owner.organizationId }
        : { kind: 'personal' },
  };
}

async function trustedInstalledItemAdmission(call: InstalledItemCall): Promise<{
  context: WorkspaceContext;
  admission: InstalledItemMutationAdmission;
}> {
  const context = await resolveTrustedInstalledItemScope(call);
  const base = await installedItemMutationAdmission(context);
  const projectOwner = await projectOwnerFence(call, context);
  const admission: InstalledItemMutationAdmission = {
    requestedScope: context,
    ...(projectOwner && { projectOwner }),
    async validateCurrent(): Promise<void> {
      await base.validateCurrent();
      await assertTrustedInstalledItemScope(call, context);
    },
  };
  await admission.validateCurrent();
  return { context, admission };
}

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

function uninstallAdmission(
  admission: InstalledItemMutationAdmission,
  signal: AbortSignal | undefined,
): InstalledItemMutationAdmission {
  let started = false;
  return {
    requestedScope: admission.requestedScope,
    ...(admission.projectOwner && { projectOwner: admission.projectOwner }),
    async validateCurrent(): Promise<void> {
      if (!started) assertUninstallNotCancelled(signal);
      await admission.validateCurrent();
      started = true;
    },
  };
}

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

async function approveInCallingChat(
  call: InstalledItemCall,
  check: ApprovalCheck,
  display: ApprovalCheckDisplay,
  refusals: { unavailable: string; notApproved: string },
  stopCallingTurn: (call: InstalledItemCall) => Promise<void>,
): Promise<void> {
  if (!call.host.worktreeActionRuntime || !call.scope || call.signal?.aborted)
    throw new AgentPortError('surface_unavailable', refusals.unavailable);
  const { requestChatApproval } =
    await import('../approvals/approval-session-registry');
  if (call.signal?.aborted)
    throw new AgentPortError('authorization_conflict', refusals.notApproved);
  const outcome = await requestChatApproval(
    call.scope.workspaceId,
    call.scope.worktreeId,
    call.scope.chatId,
    check,
    {
      ...display,
      askWhateverMode: true,
      ...(call.signal ? { signal: call.signal } : {}),
    },
  );
  if (outcome.decision !== 'allow' || call.signal?.aborted) {
    if (outcome.stopTurn) await stopCallingTurn(call);
    throw new AgentPortError('authorization_conflict', refusals.notApproved);
  }
}

export function createDesktopInstalledItemsPort(): AgentInstalledItemsPort<CanopyInjectedToolRuntime> {
  const stopCallingTurn = createCallingTurnStopper(
    'Installed item removal: Deny and stop could not stop the turn.',
  );
  return {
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
          stopTurn: () => stopCallingTurn(call),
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
      await approveInCallingChat(
        call,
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
        {
          unavailable:
            'Device MCP removal requires a live calling chat and an approval surface.',
          notApproved: 'Device MCP removal was not approved.',
        },
        stopCallingTurn,
      );
      const { forceMcpRemovalThroughCore } =
        await import('../canopy-runtime/mcp-removal-dispatch');
      if (call.signal?.aborted)
        throw new AgentPortError(
          'authorization_conflict',
          'Device MCP removal was not approved.',
        );
      return forceMcpRemovalThroughCore(request);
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
      const copies = await uninstallLinkedCopies(target);
      assertUninstallNotCancelled(call.signal);
      const approvalRequest = { target, copies };
      if (call.host.authorizeInstalledItemUninstall) {
        const allowed = await call.host.authorizeInstalledItemUninstall(
          approvalRequest,
          {
            toolUseId: call.toolUseId,
            signal: call.signal,
            stopTurn: () => stopCallingTurn(call),
          },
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
      const { installedItemUninstallApproval, installedItemUninstallCheck } =
        await import('../installed-items/installed-item-approval');
      await approveInCallingChat(
        call,
        installedItemUninstallCheck(approvalRequest),
        installedItemUninstallApproval(approvalRequest, call.toolUseId),
        {
          unavailable:
            'Uninstall requires a live calling chat and an approval surface.',
          notApproved: 'Uninstall was not approved.',
        },
        stopCallingTurn,
      );
      return uninstallApproved(target, copies, context, admission, call.signal);
    },
  };
}

export const desktopInstalledItemsPort = createDesktopInstalledItemsPort();
