import type { ReachBackServer } from '@canopy/core-runtime/node/mcp-host-requests';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import type { ReachBackAllowList } from './allow-list';

export interface ReachBackOptIn {
  readonly serverId: string;
  readonly configId: string;
  readonly displayName: string;
  readonly enabledTools: readonly string[] | null;
  readonly allowWithoutAsking: readonly string[];
}

export interface ReachBackControllerDeps {
  readonly allowList: ReachBackAllowList;
  readonly currentAccountId: () => string | null;
  readonly recordDesktopConnection: (input: {
    readonly serverId: string;
    readonly configId: string;
    readonly displayName: string;
    readonly enabledTools: string[] | null;
  }) => Promise<{ readonly connectionId: string }>;
  readonly removeConnection: (connectionId: string) => Promise<void>;
  readonly onServerOff?: (serverId: string, configId: string) => void;
  readonly now?: () => Date;
}

export class ReachBackSignedOutError extends Error {
  constructor() {
    super('Log in to allow servers in cloud chats.');
    this.name = 'ReachBackSignedOutError';
  }
}

export function createReachBackController(deps: ReachBackControllerDeps): {
  allow(
    input: ReachBackOptIn,
    expectedAccountId?: string,
  ): Promise<ReachBackServer>;
  disallow(serverId: string, configId: string): Promise<boolean>;
} {
  const now = deps.now ?? ((): Date => new Date());
  const account = (): string => {
    const accountId = deps.currentAccountId();
    if (accountId === null) throw new ReachBackSignedOutError();
    return accountId;
  };

  return {
    async allow(input, expectedAccountId) {
      const accountId = account();
      if (expectedAccountId !== undefined && accountId !== expectedAccountId)
        throw new ReachBackSignedOutError();
      const enabledTools =
        input.enabledTools === null ? null : [...new Set(input.enabledTools)];
      const allowWithoutAsking = [...new Set(input.allowWithoutAsking)].filter(
        (tool) => enabledTools === null || enabledTools.includes(tool),
      );
      const { connectionId } = await deps.recordDesktopConnection({
        serverId: input.serverId,
        configId: input.configId,
        displayName: input.displayName,
        enabledTools,
      });
      if (deps.currentAccountId() !== accountId) {
        await deps.removeConnection(connectionId).catch(() => undefined);
        throw new ReachBackSignedOutError();
      }
      const server: ReachBackServer = {
        serverId: input.serverId,
        configId: input.configId,
        connectionId,
        displayName: input.displayName,
        enabledTools,
        allowWithoutAsking,
        allowedAt: now().toISOString(),
      };
      await deps.allowList.allow(accountId, server);
      return server;
    },
    async disallow(serverId, configId) {
      const accountId = account();
      const server = (await deps.allowList.list(accountId)).find(
        (row) => row.serverId === serverId && row.configId === configId,
      );
      await deps.allowList.disallow(accountId, serverId, configId);
      deps.onServerOff?.(serverId, configId);
      if (server === undefined) return true;
      try {
        await deps.removeConnection(server.connectionId);
        return true;
      } catch (error) {
        logMainProcessWarn(
          '[cloud-reach-back] The cloud connection could not be removed.',
          error,
        );
        return false;
      }
    },
  };
}
