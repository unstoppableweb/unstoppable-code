import { agentActionInstructions } from '@canopy/agent-actions';
import { WEB_BRANDS } from '@canopy/brand/web';
import {
  validateCapabilityBundle,
  type CapabilityBundleMcpServer,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import type { AgentDelegationResult } from '@canopy/protocol/delegation';
import { resolveBrandById } from '@/lib/brand';
import {
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { getCapabilityBundleValidationPolicy } from '@/lib/capabilities/capability-bundle-config';
import { isCloudAgentActionsEnabledForApiUser } from '@/lib/feature-flags/cloud-agent-actions';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { loggerFor } from '@/lib/logger';
import { agentActionsMcpUrl } from '@/lib/mcp-connections/proxy-url';

const logger = loggerFor('agent-actions/bundle-server');

export const RESERVED_BUILT_IN_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(
  WEB_BRANDS.flatMap((brand) => [
    brand.tools.namespace,
    `${brand.tools.namespace}_ui`,
  ]),
);

export interface AgentActionsBundleServer {
  readonly server: CapabilityBundleMcpServer;
  readonly instructions: string;
}

export async function resolveAgentActionsBundleServer(
  ctx: {
    readonly user: CurrentCanopyApiUser;
    readonly brandExternalId: string;
  },
  proxyOrigin: () => Promise<string>,
): Promise<AgentActionsBundleServer | null> {
  if (isGuestPrincipal(ctx.user)) return null;
  if (!(await isCloudAgentActionsEnabledForApiUser(ctx.user))) return null;
  const brand = resolveBrandById(ctx.brandExternalId);
  if (brand === null) return null;
  let url: string;
  try {
    url = agentActionsMcpUrl(await proxyOrigin());
  } catch (error) {
    logger.warn('agent actions server left out of the bundle', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const server: CapabilityBundleMcpServer = {
    name: brand.tools.namespace,
    url,
  };
  const errors = validateCapabilityBundle(
    {
      version: 1,
      instructions: [],
      skills: [],
      mcpServers: [server],
      provenance: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
        resolved: [],
      },
      warnings: [],
    },
    getCapabilityBundleValidationPolicy(),
  );
  if (errors.length > 0) {
    logger.warn('agent actions server left out of the bundle', {
      reason: errors.join('; '),
    });
    return null;
  }
  return {
    server,
    instructions: agentActionInstructions(
      { displayName: brand.displayName, toolNamespace: brand.tools.namespace },
      { managedDelegation: await isCloudManagedDelegationEnabledFor(ctx.user) },
    ),
  };
}

export function bundleOffersManagedDelegation(
  bundle: CapabilityBundleV1,
): boolean {
  return WEB_BRANDS.some(
    (brand) =>
      bundle.mcpServers.some(
        (server) => server.name === brand.tools.namespace,
      ) &&
      bundle.instructions.includes(
        agentActionInstructions(
          {
            displayName: brand.displayName,
            toolNamespace: brand.tools.namespace,
          },
          { managedDelegation: true },
        ),
      ),
  );
}

export function delegatedChildCapabilityBundle(
  bundle: CapabilityBundleV1,
  options: {
    readonly writeGrant: 'read_only' | 'full';
    readonly toolNamespace: string;
    readonly assignedMcpServerNames: readonly string[];
  },
): AgentDelegationResult<CapabilityBundleV1> {
  if (options.writeGrant === 'full') return { ok: true, value: bundle };
  if (
    options.assignedMcpServerNames.some(
      (name) => name !== options.toolNamespace,
    )
  ) {
    return {
      ok: false,
      error: {
        code: 'capability_unavailable',
        message:
          'A delegate without write access can’t be given MCP servers yet. Leave them out, or grant write access where it’s available.',
        retryable: false,
      },
    };
  }
  return {
    ok: true,
    value: {
      ...bundle,
      mcpServers: bundle.mcpServers.filter(
        (server) => server.name === options.toolNamespace,
      ),
    },
  };
}
