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

/**
 * MCP server names only Canopy may bundle: each brand's tool namespace,
 * which the transcript renders as trusted app tools, and its `_ui` sibling.
 */
export const RESERVED_BUILT_IN_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(
  WEB_BRANDS.flatMap((brand) => [
    brand.tools.namespace,
    `${brand.tools.namespace}_ui`,
  ]),
);

export interface AgentActionsBundleServer {
  readonly server: CapabilityBundleMcpServer;
  /** Agent-facing guidance for the session's instructions. */
  readonly instructions: string;
}

/**
 * The built-in agent-actions MCP server a cloud chat's bundle carries when
 * the rollout flag is on for its owner: named for the brand's tool namespace,
 * so the agent sees `mcp__<namespace>__DispatchAction`, and served on the
 * broker origin, where the runner attaches the session credential. Null for
 * guests, a flag that is off, an unknown brand, or a broker origin the bundle
 * policy refuses; none of those is a user-visible warning.
 */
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
    // With the delegation tools, the guidance adds their completion
    // workflow (CAN-6301), and the session starts without native subagents
    // (`bundleOffersManagedDelegation`).
    instructions: agentActionInstructions(
      { displayName: brand.displayName, toolNamespace: brand.tools.namespace },
      { managedDelegation: await isCloudManagedDelegationEnabledFor(ctx.user) },
    ),
  };
}

/**
 * Whether a chat's bundle gives it the managed delegation tools: it carries
 * a brand's agent-actions server with that brand's delegation guidance,
 * which the bundle gets only while the rollout flag is on for its owner. A
 * session started with this bundle tells Core so (`managedDelegation`), and
 * Core then removes the harness's native subagents (agentic-core CAN-6299).
 * Read from the bundle rather than the flag, so a session always matches
 * the guidance it was given, a retried start included.
 */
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

/**
 * The capability bundle a managed delegation child runs with (security
 * addendum, section 4.4), from the bundle it would otherwise get: the
 * parent's when it inherits, plus what was assigned to it.
 *
 * A full-write child keeps every MCP server as given. A read-only child
 * keeps only the brand's restricted agent-actions server: the cloud runs
 * `allow-all`, and a server's read-only annotation says a tool changes
 * nothing, not that it can't send what the child read off the VM to
 * another host. Assigning it any other server by name answers
 * `capability_unavailable` instead of quietly dropping it. Skills, file
 * trees and instructions are kept for both: they add no network path.
 */
export function delegatedChildCapabilityBundle(
  bundle: CapabilityBundleV1,
  options: {
    readonly writeGrant: 'read_only' | 'full';
    /** The brand's tool namespace, which names its agent-actions server. */
    readonly toolNamespace: string;
    /** MCP servers the parent assigned explicitly, plugin servers included. */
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
