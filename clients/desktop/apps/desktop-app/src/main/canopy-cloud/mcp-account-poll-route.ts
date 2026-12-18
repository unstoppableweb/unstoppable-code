import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';

/** One poll of a sign-in await: the row and its refused sign-in's code. */
export interface AccountMcpConnectionPoll {
  readonly connection: AccountMcpConnection;
  readonly signInError: string | null;
}

/** The daemon route a sign-in await polls (CAN-9913). */
export interface AccountMcpPollRoute {
  poll(
    id: string,
    bound: { accountId: string; deadlineAt: number },
    wait: AbortSignal,
    inProcess: () => Promise<AccountMcpConnectionPoll>,
  ): Promise<AccountMcpConnectionPoll>;
  isTransient(error: unknown): boolean;
}

let route: AccountMcpPollRoute | null = null;

/**
 * lib/daemon-mcp-account-route registers its poll here when it loads. The
 * await loop reads it from here, so neither canopy-cloud/mcp-connections
 * nor any of its importers loads that route's Electron graph.
 */
export function registerAccountMcpPollRoute(next: AccountMcpPollRoute): void {
  route = next;
}

/** The registered route, or null before the route module has loaded. */
export function accountMcpPollRoute(): AccountMcpPollRoute | null {
  return route;
}
