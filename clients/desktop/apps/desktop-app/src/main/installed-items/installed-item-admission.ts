import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CatalogMcpServerDeleteProjectOwner } from '@canopy/protocol/canopy-core';
import {
  getWorkspaceContextService,
  getWorkspaceScopingContext,
} from '../lib/workspace-context-service';
import type { McpDeleteScope } from '../mcp/config-removal-service';
import type { InstalledItemMutationAdmission } from './installed-item-status-service';

function assertInstalledItemScope(context: WorkspaceContext): void {
  const scope = getWorkspaceScopingContext();
  const organizationUnavailable =
    context.kind === 'organization' &&
    !getWorkspaceContextService()
      .getState()
      .organizations.some(
        (organization) => organization.id === context.organizationId,
      );
  if (scope === undefined || organizationUnavailable) {
    throw classifyError(
      new Error(
        context.kind === 'organization'
          ? 'Current organization membership could not be verified.'
          : 'Current workspace scope could not be verified.',
      ),
      'external.state_changed',
    );
  }
}

function assertInstalledItemScopeUnavailable(): void {
  if (getWorkspaceScopingContext() !== undefined)
    throw classifyError(
      new Error('Workspace scoping changed during the status operation.'),
      'external.state_changed',
    );
}

function assertAccountEpoch(actual: number, expected?: number): void {
  if (expected !== undefined && actual !== expected)
    throw classifyError(
      new Error('The signed-in account changed during the status operation.'),
      'external.state_changed',
    );
}

function assertWorkspaceRevision(actual: number, expected?: number): void {
  if (expected !== undefined && actual !== expected)
    throw classifyError(
      new Error('The workspace context changed during the status operation.'),
      'external.state_changed',
    );
}

export async function withVerifiedInstalledItemScope<T>(
  context: WorkspaceContext,
  expectedWorkspaceRevision: number | undefined,
  expectedAccountEpoch: number | undefined,
  operation: () => Promise<T>,
  hostDerived = false,
): Promise<T> {
  const workspaceContext = getWorkspaceContextService();
  const accountEpoch = workspaceContext.accountEpoch();
  assertAccountEpoch(accountEpoch, expectedAccountEpoch);
  const workspaceRevision = workspaceContext.getState().revision;
  await workspaceContext.whenIdle();
  assertAccountEpoch(workspaceContext.accountEpoch(), accountEpoch);
  const admittedRevision = workspaceContext.getState().revision;
  assertWorkspaceRevision(admittedRevision, expectedWorkspaceRevision);
  if (hostDerived || expectedWorkspaceRevision !== undefined)
    assertWorkspaceRevision(admittedRevision, workspaceRevision);
  assertInstalledItemScope(context);
  const result = await operation();
  await workspaceContext.whenIdle();
  assertAccountEpoch(workspaceContext.accountEpoch(), accountEpoch);
  if (hostDerived || expectedWorkspaceRevision !== undefined)
    assertWorkspaceRevision(
      workspaceContext.getState().revision,
      workspaceRevision,
    );
  assertInstalledItemScope(context);
  return result;
}

/**
 * The account, context revision and scope a device MCP delete was admitted
 * under (CAN-10242), read right after `validateCurrent` passes, and the
 * calling project's saved owner it also checks. The route adds the core's
 * context instance and account epoch, read next on the daemon session, and
 * the core refuses the delete at its commit if any of them moved.
 */
export function installedItemDeleteScope(
  requestedScope: WorkspaceContext | null,
  project?: CatalogMcpServerDeleteProjectOwner,
): McpDeleteScope {
  const workspaceContext = getWorkspaceContextService();
  return {
    accountId: workspaceContext.accountId(),
    revision: workspaceContext.getState().revision,
    context: requestedScope,
    ...(project && { project }),
  };
}

export async function installedItemMutationAdmission(
  context: WorkspaceContext,
  expectedWorkspaceRevision?: number,
  expectedAccountEpoch?: number,
  hostDerived = false,
): Promise<InstalledItemMutationAdmission> {
  const workspaceContext = getWorkspaceContextService();
  const accountEpoch = workspaceContext.accountEpoch();
  assertAccountEpoch(accountEpoch, expectedAccountEpoch);
  const workspaceRevision = workspaceContext.getState().revision;
  await workspaceContext.whenIdle();
  assertAccountEpoch(workspaceContext.accountEpoch(), accountEpoch);
  const admittedRevision = workspaceContext.getState().revision;
  assertWorkspaceRevision(admittedRevision, expectedWorkspaceRevision);
  if (hostDerived || expectedWorkspaceRevision !== undefined)
    assertWorkspaceRevision(admittedRevision, workspaceRevision);
  assertInstalledItemScope(context);
  return {
    requestedScope: context,
    async validateCurrent(): Promise<void> {
      await workspaceContext.whenIdle();
      assertAccountEpoch(workspaceContext.accountEpoch(), accountEpoch);
      if (hostDerived || expectedWorkspaceRevision !== undefined)
        assertWorkspaceRevision(
          workspaceContext.getState().revision,
          workspaceRevision,
        );
      assertInstalledItemScope(context);
    },
  };
}

export async function unscopedInstalledItemMutationAdmission(
  expectedWorkspaceRevision?: number,
  expectedAccountEpoch?: number,
): Promise<InstalledItemMutationAdmission> {
  const workspaceContext = getWorkspaceContextService();
  const accountEpoch = workspaceContext.accountEpoch();
  assertAccountEpoch(accountEpoch, expectedAccountEpoch);
  const workspaceRevision = workspaceContext.getState().revision;
  assertWorkspaceRevision(workspaceRevision, expectedWorkspaceRevision);
  assertInstalledItemScopeUnavailable();
  await workspaceContext.whenIdle();
  assertAccountEpoch(workspaceContext.accountEpoch(), accountEpoch);
  if (expectedWorkspaceRevision !== undefined)
    assertWorkspaceRevision(
      workspaceContext.getState().revision,
      workspaceRevision,
    );
  assertInstalledItemScopeUnavailable();
  return {
    requestedScope: null,
    async validateCurrent(): Promise<void> {
      await workspaceContext.whenIdle();
      assertAccountEpoch(workspaceContext.accountEpoch(), accountEpoch);
      if (expectedWorkspaceRevision !== undefined)
        assertWorkspaceRevision(
          workspaceContext.getState().revision,
          workspaceRevision,
        );
      assertInstalledItemScopeUnavailable();
    },
  };
}

export async function withVerifiedUnscopedInstalledItemScope<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const admission = await unscopedInstalledItemMutationAdmission();
  const result = await operation();
  await admission.validateCurrent();
  return result;
}

export async function captureInstalledItemMutationAdmission(): Promise<{
  context?: WorkspaceContext;
  admission: InstalledItemMutationAdmission;
}> {
  const context = getWorkspaceScopingContext();
  return context === undefined
    ? { admission: await unscopedInstalledItemMutationAdmission() }
    : {
        context,
        admission: await installedItemMutationAdmission(
          context,
          undefined,
          undefined,
          true,
        ),
      };
}
