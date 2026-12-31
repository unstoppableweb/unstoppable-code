import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  CORE_MCP_MANAGEMENT_INSTRUCTION_DEFINITIONS as instructions,
  CORE_MCP_MANAGEMENT_QUERY_DEFINITIONS as queries,
  excludeFromMcpScopeClaim,
  McpScopeFillSchema,
  type McpOAuthLogin,
  type McpOAuthLoginResult,
  type McpScopeExclusion,
  type McpScopeExclusionResult,
  type McpServerScopeRead,
  type McpServerScopeResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  mcpScopeKeyForOwner,
  type WorkspaceConfigNormalizer,
} from '../workspace/workspace-config-normalizer';
import {
  createMcpServerAccountWrites,
  managementRefused,
  type McpManagementAccount,
} from './mcp-server-account-writes';

async function managementCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    // Account discovery can raise an mcpAccount-specific code. This family
    // exposes only its own refusal code and generic transport errors.
    if (
      error instanceof CanopyOperationError &&
      (!error.payload.code ||
        error.payload.code === 'core.catalog.mcpServer.managementRefused')
    )
      throw error;
    return managementRefused();
  }
}

// Discovery alone cannot override a tools challenge or turn Reconnect into
// a no-op. A keyed verification, on the other hand, tested the actual tools.
function startLogin({ probe }: McpOAuthLogin): McpOAuthLoginResult {
  if (probe.kind === 'failed') return { status: 'failed' };
  if (probe.kind === 'verified')
    return {
      status: 'completed',
      completion: probe.usedAuthorization
        ? 'already_authorized'
        : 'no_auth_required',
    };
  if (probe.kind === 'open' && !probe.needsAuth && !probe.hasStoredToken)
    return { status: 'completed' };
  // Main binds this single-use state to its presentation and credential lease.
  return { status: 'authorize', state: randomBytes(16).toString('base64url') };
}

export function createMcpServerManagement(
  dataRoot: string,
  normalizer: WorkspaceConfigNormalizer,
  cloud: McpManagementAccount | undefined,
): RuntimeModule {
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const account = createMcpServerAccountWrites(cloud);
  async function readScopeProjects(
    { projectIds, scopeKey, serverKey }: McpServerScopeRead,
    { metadata, signal }: CanopyHandlerContext,
  ): Promise<McpServerScopeResult> {
    const accountId = metadata?.expectedCloudAccountId;
    const current = await cloud?.authority.read();
    if (
      !accountId ||
      current?.kind !== 'ok' ||
      current.sessionExpired ||
      current.record?.accountId !== accountId
    )
      throw new Error('Account changed.');
    const projects: McpServerScopeResult['projects'] = [];
    for (const projectId of projectIds) {
      signal.throwIfAborted();
      const { authority, ownerMalformed, config } =
        normalizer.normalizeWorkspaceConfig(await manifests.read(projectId));
      // Leave unreadable projects visible for manual choice, as the fill runner does.
      if (authority !== 'ok' || ownerMalformed) {
        projects.push({ projectId, unreadable: true, otherChoice: true });
        continue;
      }
      const { owner, detachedOwner, ownershipTransfer } = config;
      if (mcpScopeKeyForOwner(owner) !== scopeKey) continue;
      const disabled =
        config.disabledGlobalPluginSelections?.mcpServerRefs ?? [];
      const detached =
        !owner &&
        detachedOwner !== undefined &&
        !(
          Date.parse(ownershipTransfer?.movedBackAt ?? '') >
          Date.parse(detachedOwner.detachedAt)
        );
      projects.push({
        projectId,
        storedFill: config.mcpScopeFills?.[accountId]?.[serverKey],
        ...(owner && {
          organization: {
            organizationId: owner.organizationId,
            projectId: owner.projectId,
            instanceId: owner.instanceId,
            bindingGeneration: owner.bindingGeneration,
          },
        }),
        otherChoice:
          config.temporary === true ||
          detached ||
          disabled.some(
            (ref) =>
              ref.serverId === serverKey ||
              (ref.owner === undefined && ref.serverId.startsWith('account:')),
          ),
      });
    }
    const after = await cloud?.authority.read();
    if (
      after?.kind !== 'ok' ||
      after.sessionExpired ||
      after.credentialGeneration !== current.credentialGeneration ||
      after.record?.accountId !== accountId
    )
      throw new Error('Account changed.');
    return { projects };
  }
  async function prepareExclusions(
    request: McpScopeExclusion,
    context: CanopyHandlerContext,
  ): Promise<McpScopeExclusionResult> {
    const { claimId, scopeKey, serverKey } = request;
    const scoped = await readScopeProjects(request, context);
    const projects: McpScopeExclusionResult['projects'] = [];
    for (const { projectId, storedFill, unreadable } of scoped.projects) {
      if (unreadable) continue;
      const stamped = excludeFromMcpScopeClaim(
        { [serverKey]: storedFill },
        serverKey,
        {
          claimId,
          scopeKey,
        },
      );
      projects.push({
        projectId,
        previous: storedFill,
        stamp: McpScopeFillSchema.parse(stamped[serverKey]),
      });
    }
    return { projects };
  }
  return defineRuntimeModule({
    name: 'core.catalog.mcpServer.management',
    plane: 'core',
    definitions: { queries, instructions, streams: {} },
    handlers: {
      queries: {
        'core.catalog.mcpServer.scopeProjects.exclusions': (params, context) =>
          managementCall(() => prepareExclusions(params, context)),
        'core.catalog.mcpServer.scopeProjects.read': (params, context) =>
          managementCall(() => readScopeProjects(params, context)),
      },
      instructions: {
        'core.catalog.mcpServer.oauthLogin.start': (params) =>
          Promise.resolve(startLogin(params)),
        'core.catalog.mcpServer.account.start': (params, context) =>
          managementCall(() => account.startAccount(params, context)),
        'core.catalog.mcpServer.account.update': (params, context) =>
          managementCall(() => account.updateAccount(params, context)),
      },
      streams: {},
    },
  });
}
