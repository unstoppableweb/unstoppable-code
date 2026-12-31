import type { AccountProxyResponse } from '../account-proxy/attribution';
import type {
  AgentAuditAccountProxyAccount,
  AgentAuditAccountProxyUsage,
} from '@canopy/execution-engine/types/observability';

export const MAX_AUDIT_ACCOUNT_PROXY_ACCOUNTS = 16;

function byRequests(
  left: AgentAuditAccountProxyAccount,
  right: AgentAuditAccountProxyAccount,
): number {
  return right.requests - left.requests;
}

export function addAccountProxyResponse(
  usage: AgentAuditAccountProxyUsage | undefined,
  response: AccountProxyResponse,
): AgentAuditAccountProxyUsage {
  const accounts =
    usage && usage.connectionId === response.connectionId ? usage.accounts : [];
  const existing = accounts.find(
    (account) => account.authIndex === response.authIndex,
  );
  const label = response.label ?? existing?.label;
  const provider = response.provider ?? existing?.provider;
  const next: AgentAuditAccountProxyAccount = {
    authIndex: response.authIndex,
    ...(label !== undefined ? { label } : {}),
    ...(provider !== undefined ? { provider } : {}),
    requests: (existing?.requests ?? 0) + 1,
  };
  return {
    connectionId: response.connectionId,
    accounts: [...accounts.filter((account) => account !== existing), next]
      .sort(byRequests)
      .slice(0, MAX_AUDIT_ACCOUNT_PROXY_ACCOUNTS),
  };
}

export function boundAccountProxyUsage(
  usage: AgentAuditAccountProxyUsage,
): AgentAuditAccountProxyUsage {
  return {
    connectionId: usage.connectionId,
    accounts: [...usage.accounts]
      .sort(byRequests)
      .slice(0, MAX_AUDIT_ACCOUNT_PROXY_ACCOUNTS),
  };
}

export function mergeAccountProxyUsages(
  usages: readonly AgentAuditAccountProxyUsage[],
): AgentAuditAccountProxyUsage | undefined {
  const latest = usages[usages.length - 1];
  if (!latest) return undefined;
  const accounts = new Map<string, AgentAuditAccountProxyAccount>();
  for (const usage of usages) {
    if (usage.connectionId !== latest.connectionId) continue;
    for (const account of usage.accounts) {
      const existing = accounts.get(account.authIndex);
      const label = account.label ?? existing?.label;
      const provider = account.provider ?? existing?.provider;
      accounts.set(account.authIndex, {
        authIndex: account.authIndex,
        ...(label !== undefined ? { label } : {}),
        ...(provider !== undefined ? { provider } : {}),
        requests: (existing?.requests ?? 0) + account.requests,
      });
    }
  }
  return boundAccountProxyUsage({
    connectionId: latest.connectionId,
    accounts: Array.from(accounts.values()),
  });
}
