import {
  createMcpSignInPlacementStore,
  mcpAccountScopeClaimRequest,
  McpAccountScopeRefusal,
  type McpAccountProjectsScopeRead,
  type McpSignInPlacementPort,
  type McpSignInPlacementStorage,
} from '@canopy/ui-app/capability';
import { McpAccountScopeProjectsResultSchema } from '@canopy/protocol/canopy-core/core/integration/mcp-scope-claims';
import { onlineWebCore } from '@/lib/cloud-client/cloud-workspace-defaults';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

/**
 * "All projects" of `scopeKey` for one connector over the web core (CAN-8553),
 * or null without an online connection or when it is refused.
 */
export async function readScopeProjects(
  live: WebCoreConnection | null,
  serverKey: string,
  scopeKey: string,
): Promise<McpAccountProjectsScopeRead | null> {
  if (live === null) return null;
  const reply = await live.invoker
    .request('core.integration.mcpAccount.scopeProjects', {
      serverKey,
      scopeKey,
    })
    .catch(() => null);
  if (reply === null || !reply.ok) return null;
  const parsed = McpAccountScopeProjectsResultSchema.safeParse(reply.value);
  return parsed.success ? { ...parsed.data, scopeKey } : null;
}

/** One web core request over `webCore`, refused by throwing. */
export async function webCoreRequest(
  webCore: WebCoreConnection | null,
  request: {
    readonly method: string;
    readonly params: Record<string, unknown>;
  },
): Promise<void> {
  const live = await onlineWebCore(webCore);
  if (live === null) throw new McpAccountScopeRefusal('unavailable', undefined);
  const reply = await live.invoker.request(request.method, request.params);
  if (!reply.ok)
    throw new McpAccountScopeRefusal(reply.error.kind, reply.error.code);
}

function tabStorage(): McpSignInPlacementStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * This tab's sign-in placements (CAN-8552), kept in the tab's session
 * storage: a sign-in whose popup was blocked leaves the page and comes back
 * to it, and the choice must come back with it.
 */
export const webMcpSignInPlacements =
  createMcpSignInPlacementStore(tabStorage());

/** The Projects editor's claim and scope read over `webCore`. */
export function webMcpSignInPlacementPort(
  webCore: WebCoreConnection | null,
  accountKey: string,
): McpSignInPlacementPort {
  return {
    claim: (effect) =>
      webCoreRequest(webCore, mcpAccountScopeClaimRequest(effect, true)),
    read: async ({ serverKey, scopeKey }) => {
      const read = await readScopeProjects(
        await onlineWebCore(webCore),
        serverKey,
        scopeKey,
      );
      return read === null
        ? null
        : { accountKey, claimId: read.claim?.claimId ?? null };
    },
  };
}
