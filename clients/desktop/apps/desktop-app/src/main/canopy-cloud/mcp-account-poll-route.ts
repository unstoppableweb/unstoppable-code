import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';

export interface AccountMcpConnectionPoll {
  readonly connection: AccountMcpConnection;
  readonly signInError: string | null;
}

export interface AccountMcpPollRoute {
  poll(
    id: string,
    bound: { accountId: string; deadlineAt: number },
    wait: AbortSignal,
    inProcess: () => Promise<AccountMcpConnectionPoll>,
  ): Promise<AccountMcpConnectionPoll>;
  isTransient(error: unknown): boolean;
}
