// How the proxy can be asked for one account alone (CAN-10365). CLIProxyAPI
// publishes every model of a credential that has a `prefix` a second time as
// `<prefix>/<model>`, and a request for that name is only ever served by the
// credentials with that prefix, on retries too. A prefix that exactly one
// credential has is therefore a route to that account and no other; a
// prefix several share is a pool. With `routing.force-model-prefix` off (the
// default) the credential keeps serving unprefixed requests, so giving one a
// prefix leaves Automatic routing as it was.
//
// Pure: the service reads the proxy, this decides what the answers mean.

import type {
  AccountProxyAccount,
  AccountProxyPinBlocker,
  AccountProxyPinOption,
} from '@canopy/desktop-shared/types/account-proxy';
import type { AccountProxyRouteFacts } from './pin-route-facts';

/** What a sign-in credential's published model list says about its prefix. */
export type CredentialPrefix =
  | { readonly kind: 'none' }
  | { readonly kind: 'prefix'; readonly prefix: string }
  /**
   * Read, and it publishes no models, as a turned-off credential: it can't
   * serve any route now. Turned on again, the next read (within a minute)
   * sees its prefix.
   */
  | { readonly kind: 'empty' }
  /** Couldn't be read, or names more than one candidate prefix. */
  | { readonly kind: 'unknown' };

/**
 * A sign-in credential's prefix, read from the models the proxy publishes
 * for it: with prefixes optional, every model appears both as itself and as
 * `<prefix>/<model>`; with them forced, only prefixed. Anything else, such
 * as two candidate prefixes, is unknown rather than guessed.
 */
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

/**
 * The prefix this app gives a sign-in credential that has none. Opaque: the
 * proxy's `auth_index` already names the credential to anyone who can read
 * the model list, and it says nothing about the account.
 */
export function provisionedAccountProxyPrefix(authIndex: string): string {
  return `pin-${authIndex}`;
}

/** Strips the suffixes a model name can carry that the proxy routes past. */
function baseModelName(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/\([^)]*\)$/, '');
}

/** Whether a configured model list serves `model`; true when either is unknown. */
export function servesModel(
  models: readonly string[] | null,
  model: string | undefined,
): boolean {
  if (!models || !model) return true;
  const wanted = baseModelName(model);
  return models.some((candidate) => baseModelName(candidate) === wanted);
}

/** Where one account's pin route stands. */
export type AccountProxyPinRoute =
  | { readonly kind: 'route'; readonly prefix: string }
  /** A sign-in this app can give its own prefix when it is pinned. */
  | { readonly kind: 'provision'; readonly prefix: string }
  | { readonly kind: 'blocked'; readonly blocker: AccountProxyPinBlocker };

export interface AccountProxyPinRouteInput {
  readonly accounts: readonly AccountProxyAccount[];
  readonly facts: AccountProxyRouteFacts;
  /** Sign-in credentials' prefixes by `auth_index`; absent when unread. */
  readonly credentialPrefixes: ReadonlyMap<string, CredentialPrefix>;
}

/**
 * Whether a sign-in's prefix couldn't be read. Whatever its provider, it
 * could share an operator's prefix and serve the same models (some providers
 * serve Claude models), so that prefix can't be shown to be one account's. A
 * sign-in that was read and publishes nothing serves no route, so it doesn't
 * count.
 */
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

/** Each account's prefix as far as it is known, for the uniqueness check. */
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

/**
 * Every account's pin route. A prefix counts only when no other known
 * credential has it; a sign-in without one can be given one only while
 * prefixes are optional, so its unprefixed routing doesn't change.
 */
export function resolveAccountProxyPinRoutes(
  input: AccountProxyPinRouteInput,
): Map<string, AccountProxyPinRoute> {
  const owners = knownPrefixes(input);
  const unique = (prefix: string, authIndex: string): boolean => {
    const set = owners.get(prefix);
    return set !== undefined && set.size === 1 && set.has(authIndex);
  };
  // A prefix this app gives is the credential's own id, so no other
  // credential has it; any other prefix is one only while every credential
  // that could share it has been read.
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
    // A prefix is given only while unprefixed requests keep using every
    // credential, so Automatic routing doesn't change.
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

/** The choices a chat's popup shows, one per configured account. */
export function accountProxyPinOptions(
  accounts: readonly AccountProxyAccount[],
  routes: ReadonlyMap<string, AccountProxyPinRoute>,
  facts: AccountProxyRouteFacts,
  model: string | undefined,
): AccountProxyPinOption[] {
  return accounts.map((account) => {
    const route = routes.get(account.authIndex);
    let blocker: AccountProxyPinBlocker | null =
      route === undefined
        ? 'unknown'
        : route.kind === 'blocked'
          ? route.blocker
          : null;
    if (blocker === null && account.status === 'disabled') blocker = 'disabled';
    if (
      blocker === null &&
      account.source === 'api-key' &&
      !servesModel(
        facts.configRoutes.get(account.authIndex)?.models ?? null,
        model,
      )
    )
      blocker = 'model';
    return {
      authIndex: account.authIndex,
      blocker,
      message: blocker === null ? null : accountProxyPinBlockerMessage(blocker),
    };
  });
}

/** `<prefix>/<model>`, unless the model already names that route. */
export function pinnedModelName(prefix: string, model: string): string {
  return model.startsWith(`${prefix}/`) ? model : `${prefix}/${model}`;
}
