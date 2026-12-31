import type { CuratedMcpUrlOption } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpConnectionTarget } from './AccountMcpConnection';

export type AccountMcpEndpointPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'fixed'; readonly option: CuratedMcpUrlOption }
  | { readonly kind: 'choose' };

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
