/**
 * The `addProject` query parameter (REG-3021): how a link, or the page the
 * GitHub for cloud OAuth round-trip lands on, asks `/chat` to open the Add
 * project dialog on one source.
 *
 * Browser-safe and pure, so the page, the dialog and the connection
 * controller's return path share one literal and one reading of it. The
 * parameter is a handoff, never trusted state: only the four values below
 * mean anything, and the page removes it as soon as it has acted on it so a
 * copied address bar does not carry a stale request.
 *
 * Ownership of the other parameters is deliberate. This module removes
 * `addProject` and nothing else. The `github_cloud*` family (and Better
 * Auth's `error` annotations on a link error) belongs to the GitHub for cloud
 * connection controller, which strips and consumes it itself when it mounts;
 * the page never reads or removes it here, so the controller still finds the
 * callback result it is waiting for.
 */

import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { stripGitHubCloudCallbackParams } from '@/lib/github/cloud-setup-outcome';

export const ADD_PROJECT_PARAM = 'addProject';

/**
 * What the Add project dialog can open on. `cowork` is the existing project
 * name form; the rest are the repository sources.
 */
export const ADD_PROJECT_SOURCES = [
  'cowork',
  'github',
  'url',
  'create-new',
] as const;
export type AddProjectSource = (typeof ADD_PROJECT_SOURCES)[number];

/** The source the dialog opens on when nothing asked for another. */
export const DEFAULT_ADD_PROJECT_SOURCE: AddProjectSource = 'cowork';

export function isAddProjectSource(value: unknown): value is AddProjectSource {
  return ADD_PROJECT_SOURCES.some((source) => source === value);
}

/**
 * The one stable key everything the Cloud Git gate owns on this page is
 * scoped to (the Add project dialog, its connection controller, the create
 * draft, the Repository settings tab): the authenticated account's key, and
 * only while Cloud Git is on for a signed-in, non-guest cloud user.
 * `undefined` means Cloud Git is off for this page; an empty key is no key.
 */
export function cloudGitUserKey({
  accountKey,
  cloudAgentsEnabled,
  cloudGitEnabled,
  guest,
}: {
  readonly accountKey: string | undefined;
  readonly cloudAgentsEnabled: boolean;
  readonly cloudGitEnabled: boolean;
  readonly guest: boolean;
}): string | undefined {
  if (!cloudAgentsEnabled || !cloudGitEnabled || guest) return undefined;
  return accountKey === '' ? undefined : accountKey;
}

/**
 * What the Add project dialog is given when the Cloud Git gate is on for
 * this signed-in, non-guest user. Absent means the dialog behaves exactly as
 * it did before Cloud Git: no repository sources, no connection requests.
 */
export interface AddProjectCloudGit {
  /**
   * The authenticated user's stable key (the Better Auth user id, never a
   * session id). The one connection controller and the draft store are keyed
   * by it, and a different value means a different account: drop pending
   * work and start over.
   */
  readonly userId: string;
  /** The source the dialog opens on: `cowork` unless `addProject` named another. */
  readonly initialSource: AddProjectSource;
  /**
   * A same-origin path and query (no host, no fragment) for the GitHub OAuth
   * round-trip to land on. It carries `addProject=<initialSource>` next to
   * the page's other query state, so the dialog reopens on return. Derive one
   * for a different selected source with {@link addProjectReturnTo}.
   */
  readonly returnTo: string;
}

export type AddProjectParam =
  | { readonly kind: 'absent' }
  /** Present, but not exactly one of the four sources. */
  | { readonly kind: 'invalid' }
  | { readonly kind: 'source'; readonly source: AddProjectSource };

/**
 * Reads the parameter from a query. Exactly one value naming a source counts;
 * an unknown, empty or repeated value is `invalid`, never a guess at which
 * one the sender meant.
 */
export function readAddProjectParam(params: URLSearchParams): AddProjectParam {
  if (!params.has(ADD_PROJECT_PARAM)) return { kind: 'absent' };
  const values = params.getAll(ADD_PROJECT_PARAM);
  const [value] = values;
  return values.length === 1 && isAddProjectSource(value)
    ? { kind: 'source', source: value }
    : { kind: 'invalid' };
}

export interface ConsumedAddProjectParam {
  /** The requested source, or `null` when the value was not a valid one. */
  readonly source: AddProjectSource | null;
  /**
   * The address to replace the current one with: pathname, every other query
   * entry in its order, and the hash. Only `addProject` is gone.
   */
  readonly cleanedUrl: string;
}

/**
 * Reads and removes `addProject` from a full URL. Returns `null` when the URL
 * carries no such parameter, so a caller has nothing to rewrite.
 *
 * Built on `URL` and `URLSearchParams` rather than string surgery, so the
 * pathname, the hash and every other value survive. The query is
 * re-serialized by the platform, which keeps values identical but may
 * re-encode their spelling (a space becomes `+`).
 */
export function consumeAddProjectParam(
  href: string,
): ConsumedAddProjectParam | null {
  const url = new URL(href);
  const param = readAddProjectParam(url.searchParams);
  if (param.kind === 'absent') return null;
  url.searchParams.delete(ADD_PROJECT_PARAM);
  return {
    source: param.kind === 'source' ? param.source : null,
    cleanedUrl: `${url.pathname}${url.search}${url.hash}`,
  };
}

/** The part of `window.location` a return path is derived from. */
export interface AddProjectReturnLocation {
  readonly origin: string;
  readonly pathname: string;
  readonly search: string;
}

/**
 * A same-origin `returnTo` for the GitHub OAuth round-trip that reopens the
 * Add project dialog on `source`: the current pathname and query with
 * `addProject=<source>` set in place of any earlier value. Nothing else in the
 * query changes, the fragment is dropped, and the GitHub for cloud result
 * parameters are never carried forward (the next round-trip writes its own).
 *
 * A pathname that would read as another host (`//host/…`) falls back to the
 * bare chat page rather than leaving the origin.
 */
export function addProjectReturnTo(
  source: AddProjectSource,
  location: AddProjectReturnLocation,
): string {
  const url = sameOriginUrl(location) ?? new URL(CHAT_PAGE, location.origin);
  stripGitHubCloudCallbackParams(url.searchParams);
  url.searchParams.set(ADD_PROJECT_PARAM, source);
  return `${url.pathname}${url.search}`;
}

/** The location as a URL on its own origin, or `null` when it is not one. */
export function sameOriginUrl(location: AddProjectReturnLocation): URL | null {
  if (location.pathname.startsWith('//')) return null;
  try {
    const url = new URL(
      `${location.pathname}${location.search}`,
      location.origin,
    );
    return url.origin === location.origin ? url : null;
  } catch {
    return null;
  }
}
