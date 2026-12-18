import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';

/** One poll of a sign-in await: the row and its refused sign-in's code. */
export interface AccountMcpConnectionPoll {
  readonly connection: AccountMcpConnection;
  readonly signInError: string | null;
}

/**
 * The daemon route a sign-in await polls (CAN-9913). lib/daemon-mcp-account-route
 * hands it to the await, so canopy-cloud/mcp-connections never loads that
 * route's Electron graph.
 */
export interface AccountMcpPollRoute {
  poll(
    id: string,
    bound: { accountId: string; deadlineAt: number },
    wait: AbortSignal,
    inProcess: () => Promise<AccountMcpConnectionPoll>,
  ): Promise<AccountMcpConnectionPoll>;
  isTransient(error: unknown): boolean;
}
