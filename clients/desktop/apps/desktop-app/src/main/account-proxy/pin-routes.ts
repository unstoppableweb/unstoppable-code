import type {
  AccountProxyAccount,
  AccountProxyPinBlocker,
} from '@canopy/desktop-shared/types/account-proxy';
import type { AccountProxyRouteFacts } from './pin-route-facts';

export type CredentialPrefix =
  | { readonly kind: 'none' }
  | { readonly kind: 'prefix'; readonly prefix: string }
  | { readonly kind: 'empty' }
  | { readonly kind: 'unknown' };

export function detectCredentialPrefix(
  modelIds: readonly string[],
  forceModelPrefix: boolean,
): CredentialPrefix {
  if (modelIds.length === 0) return { kind: 'empty' };
  const ids = new Set(modelIds);
  const candidates = new Set<string>();
  let prefixed = 0;
  for (const id of ids) {
    const slash = id.indexOf('/');
    if (slash <= 0) continue;
    prefixed += 1;
    const prefix = id.slice(0, slash);
    if (forceModelPrefix || ids.has(id.slice(slash + 1)))
      candidates.add(prefix);
  }
  if (forceModelPrefix) {
    if (prefixed === 0) return { kind: 'none' };
    const [only] = candidates;
    return candidates.size === 1 && prefixed === ids.size && only
      ? { kind: 'prefix', prefix: only }
      : { kind: 'unknown' };
  }
  if (candidates.size === 0) return { kind: 'none' };
  const [only] = candidates;
  return candidates.size === 1 && only
    ? { kind: 'prefix', prefix: only }
    : { kind: 'unknown' };
}

export function provisionedAccountProxyPrefix(authIndex: string): string {
  return `pin-${authIndex}`;
}

export type AccountProxyPinRoute =
  | { readonly kind: 'route'; readonly prefix: string }
  | { readonly kind: 'provision'; readonly prefix: string }
  | { readonly kind: 'blocked'; readonly blocker: AccountProxyPinBlocker };

export interface AccountProxyPinRouteInput {
  readonly accounts: readonly AccountProxyAccount[];
  readonly facts: AccountProxyRouteFacts;
  readonly credentialPrefixes: ReadonlyMap<string, CredentialPrefix>;
}

function hasUnreadSignIn(
  input: AccountProxyPinRouteInput,
  except: string,
): boolean {
  return input.accounts.some(
    (account) =>
      account.source === 'sign-in' &&
      account.authIndex !== except &&
      (input.credentialPrefixes.get(account.authIndex)?.kind ?? 'unknown') ===
        'unknown',
  );
}

function knownPrefixes(
  input: AccountProxyPinRouteInput,
): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  const add = (prefix: string, authIndex: string): void => {
    const set = owners.get(prefix) ?? new Set<string>();
    set.add(authIndex);
    owners.set(prefix, set);
  };
  for (const [authIndex, route] of input.facts.configRoutes) {
    if (route.prefix) add(route.prefix, authIndex);
  }
  for (const [authIndex, prefix] of input.credentialPrefixes) {
    if (prefix.kind === 'prefix') add(prefix.prefix, authIndex);
  }
  return owners;
}

export function resolveAccountProxyPinRoutes(
  input: AccountProxyPinRouteInput,
): Map<string, AccountProxyPinRoute> {
  const owners = knownPrefixes(input);
  const unique = (prefix: string, authIndex: string): boolean => {
    const set = owners.get(prefix);
    return set !== undefined && set.size === 1 && set.has(authIndex);
  };
  const ownRoute = (
    prefix: string,
    account: AccountProxyAccount,
  ): AccountProxyPinRoute => {
    if (!unique(prefix, account.authIndex))
      return { kind: 'blocked', blocker: 'shared-prefix' };
    if (
      prefix !== provisionedAccountProxyPrefix(account.authIndex) &&
      hasUnreadSignIn(input, account.authIndex)
    )
      return { kind: 'blocked', blocker: 'unverified' };
    return { kind: 'route', prefix };
  };
  const routes = new Map<string, AccountProxyPinRoute>();
  for (const account of input.accounts) {
    const { authIndex } = account;
    if (account.source === 'api-key') {
      const prefix = input.facts.configRoutes.get(authIndex)?.prefix ?? null;
      routes.set(
        authIndex,
        prefix === null
          ? { kind: 'blocked', blocker: 'needs-prefix' }
          : ownRoute(prefix, account),
      );
      continue;
    }
    const detected = input.credentialPrefixes.get(authIndex);
    if (!detected || detected.kind === 'unknown' || detected.kind === 'empty') {
      routes.set(authIndex, { kind: 'blocked', blocker: 'unknown' });
      continue;
    }
    if (detected.kind === 'prefix') {
      routes.set(authIndex, ownRoute(detected.prefix, account));
      continue;
    }
    if (input.facts.forceModelPrefix !== false) {
      routes.set(authIndex, {
        kind: 'blocked',
        blocker:
          input.facts.forceModelPrefix === true ? 'forced-prefix' : 'unknown',
      });
      continue;
    }
    const prefix = provisionedAccountProxyPrefix(authIndex);
    routes.set(
      authIndex,
      owners.has(prefix)
        ? { kind: 'blocked', blocker: 'shared-prefix' }
        : { kind: 'provision', prefix },
    );
  }
  return routes;
}

const BLOCKER_MESSAGES: Readonly<Record<AccountProxyPinBlocker, string>> = {
  disabled: 'Turned off in the proxy.',
  model: "Its configured models don't include this chat's model.",
  'shared-prefix':
    "Shares its model prefix with another account, so the proxy can't keep a chat on it alone.",
  'needs-prefix':
    "To pin it, give this key its own model prefix in the proxy's config.",
  'forced-prefix':
    'This proxy requires model prefixes, and this account has none.',
  unknown: "Couldn't read this account's routes from the proxy.",
  unverified:
    "Another account's model prefix couldn't be read (it may be turned off), so the proxy can't be shown to keep a chat on this account alone.",
};

export function accountProxyPinBlockerMessage(
  blocker: AccountProxyPinBlocker,
): string {
  return BLOCKER_MESSAGES[blocker];
}

export function pinnedModelName(prefix: string, model: string): string {
  return model.startsWith(`${prefix}/`) ? model : `${prefix}/${model}`;
}
