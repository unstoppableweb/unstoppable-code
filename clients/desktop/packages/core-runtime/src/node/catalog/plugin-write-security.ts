import type { ClaudeIdentityPort } from './plugin-copy-retirement';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { devNull } from 'node:os';
import { isNonPublicIpAddress } from '../non-public-address';
import { validateId } from '../identifiers';

/**
 * Canonical managed marketplace ids matching `@canopy/protocol/plugins/catalog`
 * (`BUILTIN_PLUGIN_MARKETPLACE_ID`, `CURATED_PLUGIN_MARKETPLACE_ID`). Kept
 * local here so the daemon bundle does not shift `canopy-json`'s pinned
 * `@canopy/protocol` closure ratchet in `daemon-desktop-shared-closure.test.ts`;
 * `apps/core-daemon/src/__tests__/daemon.test.ts` pins these constants in exact
 * equality with `@canopy/protocol/plugins/catalog`.
 */
export const BUILTIN_PLUGIN_MARKETPLACE_ID = 'builtin/app';
export const CURATED_PLUGIN_MARKETPLACE_ID = 'curated/cloud';

/** Matches `WORKSPACE_ROOT_REPO_ID` from `@canopy/protocol/ui-labels`. */
export const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

/**
 * Fixed remote-install refusal messages matching
 * `@canopy/protocol/plugins/remote-install`, pinned in `daemon.test.ts`.
 */
export const REMOTE_PLUGIN_SOURCE_REFUSAL =
  'Remote control can only install plugins from public https sources. Install it on this computer to use a private or local source.';

export const REMOTE_PLUGIN_SOURCE_MISMATCH =
  'Remote control can only install this plugin from the source this computer has for it. Refresh its marketplace on this computer, then try again.';

export const BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE =
  'Built-in plugin installs require the built-in or curated marketplace.';

export const PLUGIN_PROVIDER_REQUIRED_MESSAGE =
  'At least one provider is required.';

export const UNKNOWN_PLUGIN_PROVIDER_MESSAGE =
  'Unknown plugin provider requested.';

export function isBuiltInPluginMarketplaceId(id: string): boolean {
  return id === BUILTIN_PLUGIN_MARKETPLACE_ID;
}

export function isCuratedPluginMarketplaceId(id: string): boolean {
  return id === CURATED_PLUGIN_MARKETPLACE_ID;
}

export function isManagedPluginMarketplaceId(id: string): boolean {
  return isBuiltInPluginMarketplaceId(id) || isCuratedPluginMarketplaceId(id);
}

/**
 * Why a write may not touch a managed marketplace, or undefined: the one rule
 * for the daemon's plugin writes and Electron main's in-process path
 * (CAN-9911). The curated marketplace refuses removal and manual updates; the
 * built-in marketplace refuses removal. `productName` is the build's display
 * name (main passes `BRAND.displayName`, the daemon its compiled brand name);
 * a composition without one gets the same refusal without the name. Callers
 * normalize `id` first: an untrimmed id is not a managed id here.
 */
export function protectedPluginMarketplaceRefusal(
  id: string,
  write: 'remove' | 'update',
  productName?: string,
): string | undefined {
  const named = (preposition: string): string =>
    productName === undefined ? '' : ` ${preposition} ${productName}`;
  if (isCuratedPluginMarketplaceId(id)) {
    return `The curated marketplace is managed${named('by')} and ${
      write === 'remove' ? 'cannot be removed' : 'updates automatically'
    }.`;
  }
  if (write === 'remove' && isBuiltInPluginMarketplaceId(id)) {
    return `The built-in marketplace cannot be removed${named('from')}.`;
  }
  return undefined;
}

export { isNonPublicIpAddress };

/**
 * Thrown when an external-plugin clone URL fails the SSRF / local-access
 * allowlist. This module is the one implementation of the plugin source
 * rules: Electron main's in-process plugin writes re-export it through
 * `apps/desktop-app/src/main/plugins/external-plugin-url.ts` and
 * `remote-install-source-gate.ts` (CAN-9911).
 */
export class UnsafePluginCloneUrlError extends Error {
  readonly code = 'invalid_payload';
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePluginCloneUrlError';
  }
}

/** The host's name didn't resolve: offline, perhaps. Not a verdict on it. */
export const UNRESOLVED_PLUGIN_HOST_MESSAGE =
  'External plugin source host could not be resolved.';

export type PluginDnsLookup = (
  hostname: string,
) => Promise<readonly { readonly address: string }[]>;

const defaultDnsLookup: PluginDnsLookup = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

/**
 * Validates a git clone URL for a remote-principal external plugin install:
 * - https: scheme only (blocks file://, ssh://, git://, http://, SCP syntax)
 * - no embedded userinfo credentials
 * - no IPv6 literals; IPv4 literals must be public
 * - hostnames must be dotted FQDNs (blocks localhost, *.localhost, bare names)
 * - DNS must resolve to at least one address, and every resolved address must
 *   be a public IP.
 */
export async function assertSafeExternalPluginCloneUrl(
  rawUrl: string,
  dnsLookup: PluginDnsLookup = defaultDnsLookup,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafePluginCloneUrlError(
      'External plugin source must be an https:// URL.',
    );
  }
  if (url.protocol !== 'https:') {
    throw new UnsafePluginCloneUrlError(
      `External plugin source must use https (got "${url.protocol}").`,
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new UnsafePluginCloneUrlError(
      'External plugin source must not embed credentials.',
    );
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '') {
    throw new UnsafePluginCloneUrlError('External plugin source has no host.');
  }
  const family = isIP(host);
  if (family === 6) {
    throw new UnsafePluginCloneUrlError(
      'External plugin source must not target an IPv6 literal.',
    );
  }
  if (family === 4) {
    if (isNonPublicIpAddress(host)) {
      throw new UnsafePluginCloneUrlError(
        'External plugin source must not target a non-public address.',
      );
    }
    return;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new UnsafePluginCloneUrlError(
      'External plugin source must not target localhost.',
    );
  }
  if (!host.includes('.')) {
    throw new UnsafePluginCloneUrlError(
      'External plugin source host must be a fully-qualified domain name.',
    );
  }
  let resolved: readonly { readonly address: string }[];
  try {
    resolved = await dnsLookup(host);
  } catch {
    throw new UnsafePluginCloneUrlError(UNRESOLVED_PLUGIN_HOST_MESSAGE);
  }
  if (
    resolved.length === 0 ||
    resolved.some(
      ({ address }) => isIP(address) === 0 || isNonPublicIpAddress(address),
    )
  ) {
    throw new UnsafePluginCloneUrlError(
      'External plugin source host resolves to a non-public address.',
    );
  }
}

export async function restrictedPluginSourceRefusal(
  sourceUrl: string,
  dnsLookup: PluginDnsLookup = defaultDnsLookup,
): Promise<string | undefined> {
  try {
    await assertSafeExternalPluginCloneUrl(sourceUrl, dnsLookup);
    return undefined;
  } catch (error) {
    if (error instanceof UnsafePluginCloneUrlError) {
      return `${REMOTE_PLUGIN_SOURCE_REFUSAL} ${error.message}`;
    }
    throw error;
  }
}

const REMOTE_INSTALL_FAILURE_REASONS = [
  [
    /authentication failed|could not read (username|password)|terminal prompts disabled|returned error: 40[13]\b|permission denied/i,
    'authentication failed',
  ],
  [
    /not found|returned error: 404\b|does not exist/i,
    "the source wasn't found",
  ],
  [
    /could not resolve host|failed to connect|connection (refused|timed out|reset)|network is unreachable|timed out/i,
    "the source couldn't be reached",
  ],
] as const;

export function remoteInstallFailureReason(error: string): string {
  return (
    REMOTE_INSTALL_FAILURE_REASONS.find(([pattern]) =>
      pattern.test(error),
    )?.[1] ?? 'the install failed'
  );
}

/**
 * CAN-9968: the settings under which a strict clone, fetch or checkout
 * (`followRedirects: false`) lets nothing in the repository name another
 * host: redirects (and dumb-http alternates with them), submodules and a
 * template's hooks are off, and bundle and promisor addresses a server
 * advertises are ignored. Git can still follow a packfile address a hostile
 * server sends unasked, so plain http is refused; https is not. Filters need
 * a checkout with filters off (`* -filter`) as well. The person's own `url.insteadOf`,
 * proxy and credential settings still apply.
 */
export const STRICT_REMOTE_CONFIG: readonly string[] = [
  'http.followRedirects=false',
  `core.hooksPath=${devNull}`,
  'submodule.recurse=false',
  'fetch.recurseSubmodules=false',
  'transfer.bundleURI=false',
  'fetch.uriProtocols=',
  'protocol.http.allow=never',
  'promisor.acceptFromServer=none',
].flatMap((setting) => ['-c', setting]);

/** Strips userinfo, query, and fragment from a URL for safe remote display. */
export function stripUrlCredentialsForRemote(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export function remoteInstallCredentialedFailureMessage(
  stored: string,
  reason: string,
  credentialFreeUrl: (value: string) => string,
): string {
  const source = credentialFreeUrl(stored);
  return `Couldn't install this plugin from ${source === '' ? 'its source' : source}: ${reason}. Its details are in this computer's log.`;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates a marketplace repository argument before provider CLI / git execution. */
export function validateMarketplaceRepoInput(repo: string): string {
  const trimmed = repo.trim();
  if (trimmed === '') {
    throw new Error('Marketplace repository must not be empty.');
  }
  if (hasControlCharacters(trimmed)) {
    throw new Error(
      'Marketplace repository must not contain control characters.',
    );
  }
  if (trimmed.startsWith('-')) {
    throw new Error('Marketplace repository must not start with "-".');
  }
  return trimmed;
}

/** Validates a non-empty catalog name/id without control characters. */
export function validateCatalogTextInput(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new Error(`${label} must not be empty.`);
  }
  if (hasControlCharacters(trimmed)) {
    throw new Error(`${label} must not contain control characters.`);
  }
  return trimmed;
}

/**
 * Validates a ChatGPT-app stand-in MCP server candidate (CAN-6818):
 * only plugins may supply a stand-in, and the endpoint must be a valid
 * https:// URL with no embedded credentials.
 */
export function validateStandInCandidateInput(
  standIn: {
    readonly endpoint: string;
    readonly name: string;
    readonly curatedKey?: string;
  },
  itemKind: 'plugin' | 'skill',
): {
  readonly endpoint: string;
  readonly name: string;
  readonly curatedKey?: string;
} {
  if (itemKind !== 'plugin') {
    throw new Error('Only a plugin has a stand-in MCP server.');
  }
  const name = standIn.name.trim();
  if (name === '' || name.length > 80 || hasControlCharacters(name)) {
    throw new Error('Invalid stand-in MCP server.');
  }
  let parsed: URL;
  try {
    parsed = new URL(standIn.endpoint.trim());
  } catch {
    throw new Error('Invalid stand-in MCP server.');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hostname === ''
  ) {
    throw new Error('Invalid stand-in MCP server.');
  }
  const curatedKey = standIn.curatedKey?.trim();
  if (
    standIn.curatedKey !== undefined &&
    (curatedKey === undefined ||
      curatedKey === '' ||
      curatedKey.length > 200 ||
      hasControlCharacters(curatedKey))
  ) {
    throw new Error('Invalid stand-in MCP server.');
  }
  return {
    endpoint: parsed.toString(),
    name,
    ...(curatedKey !== undefined ? { curatedKey } : {}),
  };
}

/** Validates recommended-plugins scope IDs identically to desktop `validation.ts`. */
export function validateRecommendedPluginsScope(request: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}): void {
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (
    request.repoId !== undefined &&
    request.repoId !== WORKSPACE_ROOT_REPO_ID
  ) {
    validateId(request.repoId, 'repoId');
  }
}

export function normalizeRecommendationKeys(
  keys: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const key of keys ?? []) {
    const normalized = key.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

// The scan and installation must resolve repository names, paths and pins identically.
// GitHub's own rules. An owner is letters, digits and single hyphens inside,
// 39 at most; a managed user's name adds `_shortcode`. A repository can't be
// `.` or `..`, nor end in `.git` or `.wiki`.
const GITHUB_OWNER =
  /^(?=[a-z\d-]{1,39}(?:_|$))[a-z\d]+(?:-[a-z\d]+)*(?:_[a-z\d]{1,20})?$/i;
const GITHUB_REPOSITORY = /^(?!\.{1,2}$)(?!.*\.(?:git|wiki)$)[\w.-]{1,100}$/i;

/**
 * The address a marketplace entry's source names: its own `url`, or, for a
 * plugin listed by GitHub repository (`{source: 'github', repo: 'owner/name'}`),
 * that repository's (CAN-9966). None for any other source.
 */
export function manifestSourceUrl(source: unknown): string | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  if ('url' in source && typeof source.url === 'string') return source.url;
  if (
    !('source' in source && source.source === 'github') ||
    !('repo' in source && typeof source.repo === 'string')
  )
    return undefined;
  const [owner = '', name = '', ...rest] = source.repo.split('/');
  return rest.length === 0 &&
    GITHUB_OWNER.test(owner) &&
    GITHUB_REPOSITORY.test(name)
    ? `https://github.com/${owner}/${name}`
    : undefined;
}

export interface Revision {
  url: string;
  /** `/`-joined segments; empty means the repository root. */
  path: string;
  ref?: string;
  sha?: string;
}

const SHA = /^[0-9a-fA-F]{40}$/;
const REF = /^[A-Za-z0-9._/-]+$/;

function validRef(ref: string): boolean {
  return (
    REF.test(ref) &&
    !ref.startsWith('-') &&
    !ref.startsWith('/') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock') &&
    !ref.includes('..') &&
    !ref.includes('//')
  );
}

/**
 * Allow-list for a git-subdir `path`: relative, `/`-separated, no `..`, no
 * `.git`, no backslash or NUL. `.` and empty segments drop.
 */
function normalizeSubdirPath(raw: string): string | undefined {
  if (raw.length > 512 || /[\\\0]/.test(raw)) return undefined;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return undefined;
  const segments = raw.split('/').filter((part) => part !== '' && part !== '.');
  // `..x` too: containment below reads any `..`-led relative path as outside.
  if (
    segments.some(
      (part) => part.startsWith('..') || part.toLowerCase() === '.git',
    )
  )
    return undefined;
  return segments.join('/');
}

/**
 * `undefined` for any other source kind; `'invalid'` for a git-subdir entry
 * that fails the allow-list, which never installs.
 */
function parseGitSubdirSource(
  source: unknown,
): Revision | 'invalid' | undefined {
  if (
    typeof source !== 'object' ||
    source === null ||
    !('source' in source) ||
    source.source !== 'git-subdir'
  )
    return undefined;
  const url = 'url' in source ? source.url : undefined;
  const rawPath = 'path' in source ? source.path : undefined;
  const ref = 'ref' in source ? source.ref : undefined;
  const sha = 'sha' in source ? source.sha : undefined;
  if (typeof url !== 'string' || url.length === 0) return 'invalid';
  if (typeof rawPath !== 'string') return 'invalid';
  const normalized = normalizeSubdirPath(rawPath);
  if (normalized === undefined) return 'invalid';
  if (ref !== undefined && (typeof ref !== 'string' || !validRef(ref)))
    return 'invalid';
  if (sha !== undefined && (typeof sha !== 'string' || !SHA.test(sha)))
    return 'invalid';
  return {
    url,
    path: normalized,
    ...(ref === undefined ? {} : { ref }),
    ...(sha === undefined ? {} : { sha: sha.toLowerCase() }),
  };
}

/**
 * CAN-10002: the pin of a whole-repository entry (`{"source":"url"}`,
 * `{"source":"github"}`), as a root git-subdir source of `url`, so it installs
 * through the same verified checkout. `undefined` when the entry pins
 * nothing (`ref` and `sha` absent or null, as the catalog and the preview read
 * them) or is not such an entry; `'invalid'` for a pin that fails the
 * allow-list, which never installs.
 */
function parsePinnedRepositorySource(
  source: unknown,
  url: string | undefined,
): Revision | 'invalid' | undefined {
  if (
    url === undefined ||
    typeof source !== 'object' ||
    source === null ||
    ('source' in source && source.source === 'git-subdir')
  )
    return undefined;
  const ref = 'ref' in source ? (source.ref ?? undefined) : undefined;
  const sha = 'sha' in source ? (source.sha ?? undefined) : undefined;
  if (ref === undefined && sha === undefined) return undefined;
  if (ref !== undefined && (typeof ref !== 'string' || !validRef(ref)))
    return 'invalid';
  if (sha !== undefined && (typeof sha !== 'string' || !SHA.test(sha)))
    return 'invalid';
  return {
    url,
    path: '',
    ...(ref === undefined ? {} : { ref }),
    ...(sha === undefined ? {} : { sha: sha.toLowerCase() }),
  };
}

export const parseInstallSource: ClaudeIdentityPort['parseSource'] = (
  source,
) => {
  const sourceUrl = manifestSourceUrl(source);
  if (sourceUrl === undefined) return undefined;
  return {
    sourceUrl,
    gitSubdir: parseGitSubdirSource(source),
    pinned: parsePinnedRepositorySource(source, sourceUrl),
  };
};
