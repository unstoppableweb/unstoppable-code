import type { ClaudeIdentityPort } from './plugin-copy-retirement';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { devNull } from 'node:os';
import { isNonPublicIpAddress } from '../non-public-address';
import { validateId } from '../identifiers';

export const BUILTIN_PLUGIN_MARKETPLACE_ID = 'builtin/app';
export const CURATED_PLUGIN_MARKETPLACE_ID = 'curated/cloud';

export const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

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

export class UnsafePluginCloneUrlError extends Error {
  readonly code = 'invalid_payload';
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePluginCloneUrlError';
  }
}

export const UNRESOLVED_PLUGIN_HOST_MESSAGE =
  'External plugin source host could not be resolved.';

export type PluginDnsLookup = (
  hostname: string,
) => Promise<readonly { readonly address: string }[]>;

const defaultDnsLookup: PluginDnsLookup = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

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

const GITHUB_OWNER =
  /^(?=[a-z\d-]{1,39}(?:_|$))[a-z\d]+(?:-[a-z\d]+)*(?:_[a-z\d]{1,20})?$/i;
const GITHUB_REPOSITORY = /^(?!\.{1,2}$)(?!.*\.(?:git|wiki)$)[\w.-]{1,100}$/i;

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

function normalizeSubdirPath(raw: string): string | undefined {
  if (raw.length > 512 || /[\\\0]/.test(raw)) return undefined;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return undefined;
  const segments = raw.split('/').filter((part) => part !== '' && part !== '.');
  if (
    segments.some(
      (part) => part.startsWith('..') || part.toLowerCase() === '.git',
    )
  )
    return undefined;
  return segments.join('/');
}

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
