import type { CuratedMcpUrlOption } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpConnectionTarget } from './AccountMcpConnection';

/**
 * Which endpoint a curated server's start uses (REG-3034). The broker never
 * falls back to the catalog URL for a server with endpoint options: it keeps
 * the endpoint a stored connection already uses, takes the only option, and
 * otherwise refuses with `endpoint_required`. Hosts mirror that so they can
 * name the endpoint, or ask for one before Connect. A stored connection is
 * matched by its upstream host, the only part of its URL the cloud reports;
 * when that is ambiguous the user chooses, and an endpoint the broker no
 * longer keeps opens the same choice from its refusal.
 */
export type AccountMcpEndpointPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'fixed'; readonly option: CuratedMcpUrlOption }
  | { readonly kind: 'choose' };

/** The stored connection's endpoint host, when there is a connection. */
export interface AccountMcpEndpointConnection {
  readonly upstreamHost?: string;
}

function urlHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function accountMcpEndpointPlan(
  options: readonly CuratedMcpUrlOption[] | undefined,
  connection: AccountMcpEndpointConnection | null,
): AccountMcpEndpointPlan {
  if (!options?.length) return { kind: 'none' };
  if (options.length === 1) return { kind: 'fixed', option: options[0] };
  const host = connection?.upstreamHost;
  const kept = host
    ? options.filter((option): boolean => urlHost(option.url) === host)
    : [];
  return kept.length === 1
    ? { kind: 'fixed', option: kept[0] }
    : { kind: 'choose' };
}

/** The endpoint fields of a curated server's connect target. */
export function accountMcpEndpointTarget(
  options: readonly CuratedMcpUrlOption[] | undefined,
  connection: AccountMcpEndpointConnection | null,
): Pick<
  AccountMcpConnectionTarget,
  'endpointOptions' | 'endpointChoiceRequired'
> {
  if (!options?.length) return {};
  return {
    endpointOptions: options,
    endpointChoiceRequired:
      accountMcpEndpointPlan(options, connection).kind === 'choose',
  };
}
