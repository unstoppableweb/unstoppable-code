export type ReferenceEnrichmentMode = 'replace' | 'hover' | 'off';

export interface LinearIssuePreviewRequest {
  readonly identifier: string;
  readonly workspaceSlug?: string;
}

export const LINEAR_STATUS_TYPES = [
  'triage',
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
] as const;

export type LinearStatusType = (typeof LINEAR_STATUS_TYPES)[number];

export function isLinearStatusType(value: unknown): value is LinearStatusType {
  return LINEAR_STATUS_TYPES.some((type) => type === value);
}

const LINEAR_AVATAR_URL_MAX_LENGTH = 2_048;

export function isLinearAvatarUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > LINEAR_AVATAR_URL_MAX_LENGTH
  ) {
    return false;
  }
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export interface LinearIssuePreview {
  readonly identifier: string;
  readonly title: string;
  readonly url: string;
  readonly description: string | null;
  readonly status: string | null;
  readonly statusType?: LinearStatusType | null;
  readonly assignee: string | null;
  readonly assigneeAvatarUrl?: string | null;
  readonly project: string | null;
  readonly updatedAt: string;
}

export type LinearIssuePreviewResult =
  | {
      readonly status: 'ok';
      readonly scope: string;
      readonly preview: LinearIssuePreview;
    }
  | { readonly status: 'disconnected' }
  | { readonly status: 'unavailable'; readonly scope: string }
  | { readonly status: 'rate-limited'; readonly retryAfterMs: number | null }
  | { readonly status: 'failed' };

export type LinearTeamKeysResult =
  | {
      readonly status: 'ok';
      readonly scope: string;
      readonly keys: readonly string[];
      readonly fetchedAt: number;
    }
  | { readonly status: 'disconnected' }
  | {
      readonly status: 'rate-limited';
      readonly scope: string;
      readonly retryAfterMs: number | null;
    }
  | { readonly status: 'failed'; readonly scope: string };

export interface LinearPreviewScope {
  readonly scope: string | null;
}

export const LINEAR_TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,15}$/;
export const LINEAR_ISSUE_IDENTIFIER_PATTERN = /^[A-Z][A-Z0-9]{0,15}-\d{1,9}$/;
export const LINEAR_WORKSPACE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isLinearIssuePreviewRequest(
  value: unknown,
): value is LinearIssuePreviewRequest {
  if (typeof value !== 'object' || value === null) return false;
  const identifier: unknown = Reflect.get(value, 'identifier');
  const workspaceSlug: unknown = Reflect.get(value, 'workspaceSlug');
  return (
    typeof identifier === 'string' &&
    LINEAR_ISSUE_IDENTIFIER_PATTERN.test(identifier) &&
    (workspaceSlug === undefined ||
      (typeof workspaceSlug === 'string' &&
        LINEAR_WORKSPACE_SLUG_PATTERN.test(workspaceSlug)))
  );
}

export const LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH = 256;

export function parseLinearIssueSearchQuery(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH * 4
  ) {
    return null;
  }
  const query = value.trim();
  if (
    query.length === 0 ||
    query.length > LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH ||
    // eslint-disable-next-line no-control-regex -- matching these is the point
    /[\u0000-\u001F\u007F-\u009F]/.test(query)
  ) {
    return null;
  }
  return query;
}

export const LINEAR_ISSUE_TITLE_MAX_CODE_POINTS = 512;

export function linearTeamKeyOf(identifier: string): string {
  return identifier.slice(0, identifier.lastIndexOf('-'));
}

const LINK_TEXT_MAX_LENGTH = 100_000;
const LINK_URL_MAX_LENGTH = 2_048;
const WHOLE_LINK_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+$/i;
const LINK_TRAILING_PUNCTUATION_RE = /[)\]},.;:!]$/;

export interface IssueReferenceLink {
  readonly identifier: string;
  readonly site: string;
}

export function parseIssueChipLink(
  href: string,
  parseLink: (url: string) => IssueReferenceLink | null,
): IssueReferenceLink | null {
  if (
    href.length > LINK_TEXT_MAX_LENGTH ||
    !WHOLE_LINK_RE.test(href) ||
    LINK_TRAILING_PUNCTUATION_RE.test(href)
  ) {
    return null;
  }
  const bare = href.split(/[?#]/, 1)[0];
  if (bare.length > LINK_URL_MAX_LENGTH) return null;
  const link = parseLink(href);
  if (!link) return null;
  let url: URL;
  try {
    url = new URL(bare);
  } catch {
    return null;
  }
  return (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.port
    ? null
    : link;
}

export const ISSUE_TRACKER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const ISSUE_TRACKER_ENRICHMENT_MODES_MAX = 16;

export const LINEAR_ISSUE_KEY_TOKEN = /[A-Za-z][A-Za-z0-9]*-\d+/;

export const JIRA_ISSUE_KEY_TOKEN = /[A-Za-z][A-Za-z0-9_]*-\d+/;

export interface IssueReferenceShape {
  readonly id: string;
  readonly keyToken: RegExp;
  readonly isIssueIdentifier: (key: string) => boolean;
  readonly parseLink: (href: string) => IssueReferenceLink | null;
}

export function isPlainIssueKeyToken(token: RegExp): boolean {
  if (token.flags !== '') return false;
  const source = token.source;
  let inClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      const next = source[index + 1];
      if (!inClass && /[bBk1-9]/.test(next ?? '')) return false;
      index += 1;
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
    } else if (char === '^' || char === '$') {
      return false;
    }
  }
  return true;
}

const issueKeyPatterns = new WeakMap<readonly IssueReferenceShape[], RegExp>();

function issueKeyPattern(shapes: readonly IssueReferenceShape[]): RegExp {
  const known = issueKeyPatterns.get(shapes);
  if (known) return known;
  const tokens = [...new Set(shapes.map((shape) => shape.keyToken.source))];
  const pattern = new RegExp(
    `(?:^|[^A-Za-z0-9_./@-])(${tokens.map((token) => `(?:${token})`).join('|')})(?![A-Za-z0-9_/@-]|\\.[A-Za-z0-9_])`,
    'g',
  );
  issueKeyPatterns.set(shapes, pattern);
  return pattern;
}

export interface IssueKeyMatch {
  readonly start: number;
  readonly end: number;
  readonly identifier: string;
}

export function findIssueKeys(
  text: string,
  shapes: readonly IssueReferenceShape[],
): IssueKeyMatch[] {
  return mapIssueKeys(text, shapes, (start, end, identifier) => ({
    start,
    end,
    identifier,
  }));
}

export function mapIssueKeys<T>(
  text: string,
  shapes: readonly IssueReferenceShape[],
  build: (start: number, end: number, identifier: string) => T,
): T[] {
  if (shapes.length === 0) return [];
  const found: T[] = [];
  for (const match of text.matchAll(issueKeyPattern(shapes))) {
    const end = match.index + match[0].length;
    found.push(build(end - match[1].length, end, match[1].toUpperCase()));
  }
  return found;
}

export interface IssueLinkMatch extends IssueReferenceLink {
  readonly providerId: string;
}

export function findIssueLink(
  href: string,
  shapes: readonly IssueReferenceShape[],
): IssueLinkMatch | null {
  for (const shape of shapes) {
    const link = shape.parseLink(href);
    if (link) return { providerId: shape.id, ...link };
  }
  return null;
}

export type IssueStatusType = LinearStatusType;

export type IssuePreviewData = LinearIssuePreview;

export interface IssueReferenceRequest {
  readonly identifier: string;
  readonly site?: string;
}

export interface TrackerIssueReferenceRequest extends IssueReferenceRequest {
  readonly providerId: string;
}

export interface IssueKeyPrefixesRequest {
  readonly providerId: string;
  readonly projectId?: string;
}

export type IssuePreviewResult = LinearIssuePreviewResult;

export type IssueKeyPrefixesResult =
  | LinearTeamKeysResult
  | { readonly status: 'excluded' };

export interface ReferenceEnrichmentModes {
  readonly linear: ReferenceEnrichmentMode;
  readonly github: ReferenceEnrichmentMode;
  readonly issueTrackers?: Readonly<Record<string, ReferenceEnrichmentMode>>;
  readonly otherIssueTrackers?: ReferenceEnrichmentMode;
}

export function referenceEnrichmentModeOf(
  modes: ReferenceEnrichmentModes,
  provider: string,
): ReferenceEnrichmentMode {
  if (provider === 'linear') return modes.linear;
  if (provider === 'github') return modes.github;
  const chosen: unknown = modes.issueTrackers?.[provider];
  return isReferenceEnrichmentMode(chosen)
    ? chosen
    : (modes.otherIssueTrackers ?? modes.linear);
}

export function isReferenceEnrichmentMode(
  value: unknown,
): value is ReferenceEnrichmentMode {
  return value === 'replace' || value === 'hover' || value === 'off';
}

export interface IssueTrackerChoice {
  readonly project: string | null;
  readonly organization: string | null;
}

export const AUTOMATIC_ISSUE_TRACKER_CHOICE: IssueTrackerChoice = {
  project: null,
  organization: null,
};

export interface IssueKeyClaimant {
  readonly id: string;
  readonly isIssueIdentifier: (key: string) => boolean;
  readonly keyPrefixOf: (key: string) => string | null;
  readonly keyPrefixes: ReadonlySet<string> | null;
}

export type IssueReferenceCandidate =
  | { readonly kind: 'link'; readonly providerId: string }
  | { readonly kind: 'key'; readonly key: string };

export type IssueReferenceResolution =
  | { readonly kind: 'provider'; readonly providerId: string }
  | { readonly kind: 'ambiguous'; readonly providerIds: readonly string[] }
  | null;

function claims(provider: IssueKeyClaimant, key: string): boolean {
  if (!provider.isIssueIdentifier(key)) return false;
  const prefix = provider.keyPrefixOf(key);
  return prefix !== null && provider.keyPrefixes?.has(prefix) === true;
}

export function resolveIssueReference(
  candidate: IssueReferenceCandidate,
  providers: readonly IssueKeyClaimant[],
  choice: IssueTrackerChoice = AUTOMATIC_ISSUE_TRACKER_CHOICE,
): IssueReferenceResolution {
  if (candidate.kind === 'link') {
    return providers.some((provider) => provider.id === candidate.providerId)
      ? { kind: 'provider', providerId: candidate.providerId }
      : null;
  }
  const claimants = providers
    .filter((provider) => claims(provider, candidate.key))
    .map((provider) => provider.id);
  const chosen = choice.project ?? choice.organization;
  if (chosen !== null) {
    return claimants.includes(chosen)
      ? { kind: 'provider', providerId: chosen }
      : null;
  }
  if (claimants.length === 0) return null;
  return claimants.length === 1
    ? { kind: 'provider', providerId: claimants[0] }
    : { kind: 'ambiguous', providerIds: claimants };
}

export type GitHubPreviewTarget =
  | {
      readonly kind: 'repository';
      readonly owner: string;
      readonly repository: string;
    }
  | {
      readonly kind: 'item';
      readonly owner: string;
      readonly repository: string;
      readonly number: number;
    };

export type GitHubReferenceOrigin =
  | {
      readonly kind: 'worktree';
      readonly projectId: string;
      readonly worktreeId: string;
    }
  | { readonly kind: 'cowork' };

export interface GitHubOriginRepository {
  readonly repository: {
    readonly owner: string;
    readonly repository: string;
  } | null;
}

export type GitHubItemState = 'open' | 'closed' | 'merged';

export interface GitHubItemPreview {
  readonly kind: 'item';
  readonly owner: string;
  readonly repository: string;
  readonly number: number;
  readonly itemType: 'pull' | 'issue';
  readonly title: string;
  readonly url: string;
  readonly description: string | null;
  readonly state: GitHubItemState;
  readonly draft: boolean;
  readonly author: string | null;
  readonly authorAvatarUrl?: string | null;
  readonly updatedAt: string;
  readonly pull?: GitHubPullPreviewFacts;
}

export interface GitHubPullPreviewFacts {
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly mergeable: 'mergeable' | 'conflicting' | 'unknown';
  readonly checks: 'passing' | 'failing' | 'pending' | 'none';
  readonly reviewDecision: 'approved' | 'changes_requested' | null;
  readonly inMergeQueue: boolean;
}

const GITHUB_AVATAR_HOST = 'avatars.githubusercontent.com';
const GITHUB_AVATAR_URL_MAX_LENGTH = 512;

export function isGitHubAvatarUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > GITHUB_AVATAR_URL_MAX_LENGTH
  )
    return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === GITHUB_AVATAR_HOST &&
      url.port === '' &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function parseGitHubPullPreviewFacts(
  value: unknown,
): GitHubPullPreviewFacts | null {
  if (typeof value !== 'object' || value === null) return null;
  const field = (name: string): unknown => Reflect.get(value, name);
  const additions = field('additions');
  const deletions = field('deletions');
  const changedFiles = field('changedFiles');
  const mergeable = field('mergeable');
  const checks = field('checks');
  const reviewDecision = field('reviewDecision');
  const inMergeQueue = field('inMergeQueue');
  if (
    !isCount(additions) ||
    !isCount(deletions) ||
    !isCount(changedFiles) ||
    (mergeable !== 'mergeable' &&
      mergeable !== 'conflicting' &&
      mergeable !== 'unknown') ||
    (checks !== 'passing' &&
      checks !== 'failing' &&
      checks !== 'pending' &&
      checks !== 'none') ||
    (reviewDecision !== 'approved' &&
      reviewDecision !== 'changes_requested' &&
      reviewDecision !== null) ||
    typeof inMergeQueue !== 'boolean'
  )
    return null;
  return {
    additions,
    deletions,
    changedFiles,
    mergeable,
    checks,
    reviewDecision,
    inMergeQueue,
  };
}

export interface GitHubRepositoryPreview {
  readonly kind: 'repository';
  readonly owner: string;
  readonly repository: string;
  readonly fullName: string;
  readonly url: string;
  readonly description: string | null;
  readonly private: boolean;
  readonly archived: boolean;
  readonly updatedAt: string;
}

export type GitHubPreview = GitHubItemPreview | GitHubRepositoryPreview;

export type GitHubPreviewResult =
  | {
      readonly status: 'ok';
      readonly scope: string;
      readonly preview: GitHubPreview;
      readonly fetchedAt?: number;
    }
  | { readonly status: 'disconnected' }
  | { readonly status: 'unavailable'; readonly scope: string }
  | { readonly status: 'rate-limited'; readonly retryAfterMs: number | null }
  | { readonly status: 'failed' };

export interface GitHubPreviewScope {
  readonly scope: string | null;
  readonly retryAfterMs?: number;
}

export const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
export const GITHUB_REPOSITORY_PATTERN = /^[a-z0-9_.-]{1,100}$/;
export const GITHUB_ITEM_NUMBER_MAX = 2_147_483_647;
export const GITHUB_TITLE_MAX_CODE_POINTS = 512;
const ORIGIN_ID_MAX_LENGTH = 256;

export function isGitHubRepositoryName(
  owner: unknown,
  repository: unknown,
): boolean {
  return (
    typeof owner === 'string' &&
    typeof repository === 'string' &&
    GITHUB_OWNER_PATTERN.test(owner) &&
    GITHUB_REPOSITORY_PATTERN.test(repository) &&
    repository !== '.' &&
    repository !== '..'
  );
}

export function isGitHubItemNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= GITHUB_ITEM_NUMBER_MAX
  );
}

export function isGitHubPreviewTarget(
  value: unknown,
): value is GitHubPreviewTarget {
  if (typeof value !== 'object' || value === null) return false;
  const kind: unknown = Reflect.get(value, 'kind');
  if (
    !isGitHubRepositoryName(
      Reflect.get(value, 'owner'),
      Reflect.get(value, 'repository'),
    )
  ) {
    return false;
  }
  if (kind === 'repository') return true;
  return kind === 'item' && isGitHubItemNumber(Reflect.get(value, 'number'));
}

function isOriginId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ORIGIN_ID_MAX_LENGTH
  );
}

export function isGitHubReferenceOrigin(
  value: unknown,
): value is GitHubReferenceOrigin {
  if (typeof value !== 'object' || value === null) return false;
  const kind: unknown = Reflect.get(value, 'kind');
  if (kind === 'cowork') return true;
  return (
    kind === 'worktree' &&
    isOriginId(Reflect.get(value, 'projectId')) &&
    isOriginId(Reflect.get(value, 'worktreeId'))
  );
}

export function gitHubPreviewTargetKey(target: GitHubPreviewTarget): string {
  return target.kind === 'repository'
    ? `github.com/${target.owner}/${target.repository}`
    : `github.com/${target.owner}/${target.repository}#${target.number}`;
}
