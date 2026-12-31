import { create } from 'zustand';
import type { CanopyClient } from '@canopy/app-core';
import {
  GITHUB_TITLE_MAX_CODE_POINTS,
  ISSUE_TRACKER_ID_PATTERN,
  LINEAR_ISSUE_TITLE_MAX_CODE_POINTS,
  LINEAR_TEAM_KEY_PATTERN,
  gitHubPreviewTargetKey,
  isGitHubAvatarUrl,
  isGitHubItemNumber,
  isGitHubRepositoryName,
  isLinearAvatarUrl,
  isLinearStatusType,
  parseGitHubPullPreviewFacts,
  referenceEnrichmentModeOf,
  type GitHubPreview,
  type GitHubPreviewTarget,
  type GitHubReferenceOrigin,
  type IssueKeyPrefixesResult,
  type IssuePreviewData,
  type IssuePreviewResult,
  type IssueReferenceRequest,
  type LinearIssuePreview,
  type LinearIssuePreviewRequest,
  type ReferenceEnrichmentMode,
  type ReferenceEnrichmentModes,
} from '@canopy/protocol/reference-previews';
import {
  CLIENT_STORE_DISPOSE,
  createClientStore,
  type ClientStore,
} from '../create-client-store';

export type ReferencePreviewProvider = string;

const LINEAR = 'linear';
const GITHUB = 'github';
const JIRA = 'jira';

export type ReferencePreviewView<P> =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly preview: P;
      readonly checkedAt: number;
      readonly refreshing: boolean;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: 'disconnected' | 'unavailable' | 'failed';
    };

export type LinearPreviewView = ReferencePreviewView<LinearIssuePreview>;
export type GitHubPreviewView = ReferencePreviewView<GitHubPreview>;

export interface GitHubRepositoryName {
  readonly owner: string;
  readonly repository: string;
}

export interface LinearTeamCatalog {
  readonly status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'excluded';
  readonly keys: ReadonlySet<string> | null;
  readonly connected: boolean;
  readonly settled: boolean;
}

export type IssueKeyCatalogState = LinearTeamCatalog;

export type IssuePreviewStoreView = ReferencePreviewView<IssuePreviewData>;

export interface IssuePreviewSource {
  readonly id: string;
  readonly freshMs: number;
  readonly perProject: boolean;
  readonly isPreviewUrl: (url: string) => boolean;
  readonly isKeyPrefix: (value: string) => boolean;
  readonly readScope: () => Promise<{
    readonly scope: string | null;
    readonly retryAfterMs?: number;
  }>;
  readonly read: (
    request: IssueReferenceRequest,
  ) => Promise<IssuePreviewResult>;
  readonly listKeyPrefixes: (
    projectId: string | null,
  ) => Promise<IssueKeyPrefixesResult>;
}

export interface LinearPreviewStoreState {
  readonly views: Readonly<Record<string, LinearPreviewView>>;
  readonly teamCatalog: LinearTeamCatalog;
  readonly epoch: number;
  readonly load: (
    request: LinearIssuePreviewRequest,
  ) => Promise<LinearIssuePreview | null>;
  readonly ensureTeamCatalog: () => void;
  readonly watch: (request: LinearIssuePreviewRequest) => () => void;
  readonly githubViews: Readonly<Record<string, GitHubPreviewView>>;
  readonly githubConnected: boolean;
  readonly githubEpoch: number;
  readonly ensureGitHubConnection: () => void;
  readonly loadGitHub: (
    target: GitHubPreviewTarget,
  ) => Promise<GitHubPreview | null>;
  readonly watchGitHub: (target: GitHubPreviewTarget) => () => void;
  readonly githubOrigins: Readonly<Record<string, GitHubRepositoryName | null>>;
  readonly ensureGitHubOrigin: (origin: GitHubReferenceOrigin) => void;
  readonly issueViews: Readonly<
    Record<string, Readonly<Record<string, IssuePreviewStoreView>>>
  >;
  readonly issueCatalogs: Readonly<Record<string, IssueKeyCatalogState>>;
  readonly issueEpochs: Readonly<Record<string, number>>;
  readonly loadIssue: (
    providerId: string,
    request: IssueReferenceRequest,
  ) => Promise<IssuePreviewData | null>;
  readonly watchIssue: (
    providerId: string,
    request: IssueReferenceRequest,
  ) => () => void;
  readonly ensureIssueCatalog: (
    providerId: string,
    projectId: string | null,
  ) => () => void;
}

export type ReferenceTitleSlot =
  | { readonly kind: 'title'; readonly title: string }
  | { readonly kind: 'pending'; readonly reading: boolean }
  | { readonly kind: 'none' };

export type LinearTitleSlot = ReferenceTitleSlot;

const PENDING_IDLE: ReferenceTitleSlot = { kind: 'pending', reading: false };
const PENDING_READING: ReferenceTitleSlot = { kind: 'pending', reading: true };
const NO_TITLE: ReferenceTitleSlot = { kind: 'none' };

function titleSlot<P>(
  view: ReferencePreviewView<P> | undefined,
  titleOf: (preview: P) => string | null,
): ReferenceTitleSlot {
  if (view === undefined) return PENDING_IDLE;
  switch (view.status) {
    case 'loading':
      return PENDING_READING;
    case 'ready': {
      const title = titleOf(view.preview);
      return title ? { kind: 'title', title } : NO_TITLE;
    }
    default:
      return NO_TITLE;
  }
}

export function issueTitleSlot(
  view: IssuePreviewStoreView | undefined,
): ReferenceTitleSlot {
  return titleSlot(view, (preview) => preview.title);
}

export const linearTitleSlot = issueTitleSlot;

export function githubTitleSlot(
  view: GitHubPreviewView | undefined,
): ReferenceTitleSlot {
  return titleSlot(view, (preview) =>
    preview.kind === 'item' ? preview.title : preview.description,
  );
}

export const LINEAR_PREVIEW_CACHE_LIMITS = {
  maxEntries: 1000,
  maxSerializedChars: 1024 * 1024,
  maxTeamKeys: 5000,
  maxCatalogChars: 256 * 1024,
  catalogReadMs: 15 * 1000,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
  freshMs: 5 * 60 * 1000,
  negativeMs: 60 * 1000,
} as const;

export const LINEAR_VISIBILITY_QUEUE_LIMITS = {
  debounceMs: 150,
  concurrent: 2,
  pending: 20,
} as const;

const IDLE_CATALOG: LinearTeamCatalog = {
  status: 'idle',
  keys: null,
  connected: false,
  settled: false,
};

export const REFERENCE_PREVIEW_STORAGE_KEY = 'canopy.referencePreviews.v1';
export const REFERENCE_PREVIEW_RESET_KEY = 'canopy.referencePreviews.reset.v1';

interface EntryFields {
  readonly scope: string;
  readonly key: string;
  readonly checkedAt: number;
  usedAt: number;
}

type GitHubCachedEntry = EntryFields & {
  readonly provider: typeof GITHUB;
  readonly preview: GitHubPreview;
};

type IssueCachedEntry = EntryFields & {
  readonly provider: string;
  readonly preview: IssuePreviewData;
};

type CachedEntry = GitHubCachedEntry | IssueCachedEntry;

function isGitHubEntry(entry: CachedEntry): entry is GitHubCachedEntry {
  return entry.provider === GITHUB;
}

interface SavedCatalog {
  readonly scope: string;
  readonly keys: readonly string[];
  readonly checkedAt: number;
}

interface ForeignEntry {
  readonly provider: string;
  readonly checkedAt: number;
  readonly usedAt: number;
  readonly json: string;
}

interface ForeignIssueCache {
  readonly entries: readonly ForeignEntry[];
  readonly scopes: ReadonlyMap<string, string>;
  readonly catalogs: ReadonlyMap<string, SavedCatalog>;
}

const NO_FOREIGN_CACHE: ForeignIssueCache = {
  entries: [],
  scopes: new Map(),
  catalogs: new Map(),
};

const FOREIGN_KEY_PREFIX_MAX = 64;

const isForeignKeyPrefix = (value: string): boolean =>
  value.length > 0 && value.length <= FOREIGN_KEY_PREFIX_MAX;

interface SavedGitHubOrigin {
  readonly key: string;
  readonly repository: GitHubRepositoryName | null;
  readonly checkedAt: number;
}

function isGitHubOriginKey(key: string): boolean {
  const parts = key.split('\0');
  return (
    parts.length === 2 &&
    parts.every((part) => part.length > 0 && part.length <= 256)
  );
}

interface SavedState {
  readonly scope: string | null;
  readonly githubScope: string | null;
  readonly issueScopes: ReadonlyMap<string, string>;
  readonly entries: Map<string, CachedEntry>;
  readonly catalog: SavedCatalog | null;
  readonly issueCatalogs: ReadonlyMap<string, SavedCatalog>;
  readonly origins: readonly SavedGitHubOrigin[];
}

const SCOPE_FIELD = { linear: 'scope', github: 'githubScope' } as const;
const ISSUE_SCOPES_FIELD = 'issueScopes';
const ISSUE_CATALOGS_FIELD = 'issueCatalogs';
const ISSUE_CATALOGS_MAX = 64;
const PROJECT_CATALOGS_MAX = 32;

const WRITE_DELAY_MS = 250;
const TOUCH_INTERVAL_MS = 60 * 1000;
const TOUCH_WRITE_DELAY_MS = 2 * 1000;

export interface LinearPreviewStoreDeps {
  readonly now: () => number;
  readonly storage: () => Storage | null;
}

export interface LinearPreviewStoreOptions {
  readonly issueSources?: readonly IssuePreviewSource[];
}

const liveStoreResets = new Set<
  (provider: ReferencePreviewProvider | undefined) => void
>();
const liveModeChanges = new Set<() => void>();
let enrichmentModes: ReferenceEnrichmentModes = {
  linear: 'replace',
  github: 'replace',
};

export function setReferenceEnrichmentModes(
  modes: ReferenceEnrichmentModes,
): void {
  enrichmentModes = {
    linear: modes.linear,
    github: modes.github,
    ...(modes.issueTrackers === undefined
      ? {}
      : { issueTrackers: { ...modes.issueTrackers } }),
    ...(modes.otherIssueTrackers === undefined
      ? {}
      : { otherIssueTrackers: modes.otherIssueTrackers }),
  };
  liveModeChanges.forEach((change) => change());
}

export function issuePreviewKey(
  providerId: string,
  request: IssueReferenceRequest,
): string {
  const key = `${request.site ?? '*'}/${request.identifier}`;
  return providerId === LINEAR ? key : `${providerId}:${key}`;
}

export function issueCatalogKey(
  providerId: string,
  projectId: string | null,
): string {
  return projectId === null ? providerId : `${providerId}\0${projectId}`;
}

function catalogProviderOf(key: string): string {
  const end = key.indexOf('\0');
  return end < 0 ? key : key.slice(0, end);
}

export function linearPreviewSource(client: CanopyClient): IssuePreviewSource {
  return {
    id: LINEAR,
    freshMs: LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
    perProject: false,
    isPreviewUrl: (url) => url.startsWith('https://linear.app/'),
    isKeyPrefix: (value) => LINEAR_TEAM_KEY_PATTERN.test(value),
    readScope: () => client.query('referencePreview.linearScope', {}),
    read: (request) =>
      client.query(
        'referencePreview.linearIssue',
        request.site === undefined
          ? { identifier: request.identifier }
          : { identifier: request.identifier, workspaceSlug: request.site },
      ),
    listKeyPrefixes: () => client.query('referencePreview.linearTeams', {}),
  };
}

const JIRA_PREVIEW_URL = /^https:\/\/[a-z0-9-]+\.atlassian\.net\//;
const JIRA_KEY_PREFIX = /^[A-Z][A-Z0-9_]{0,31}$/;

export function jiraPreviewSource(client: CanopyClient): IssuePreviewSource {
  return {
    id: JIRA,
    freshMs: LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
    perProject: true,
    isPreviewUrl: (url) => JIRA_PREVIEW_URL.test(url),
    isKeyPrefix: (value) => JIRA_KEY_PREFIX.test(value),
    readScope: async () => {
      const keys = await client.query('referencePreview.issueKeys', {
        providerId: JIRA,
      });
      if (!('scope' in keys)) return { scope: null };
      return keys.status === 'rate-limited' && keys.retryAfterMs !== null
        ? { scope: keys.scope, retryAfterMs: keys.retryAfterMs }
        : { scope: keys.scope };
    },
    read: (request) =>
      client.query('referencePreview.issue', { ...request, providerId: JIRA }),
    listKeyPrefixes: (projectId) =>
      client.query('referencePreview.issueKeys', {
        providerId: JIRA,
        ...(projectId === null ? {} : { projectId }),
      }),
  };
}

function readyView<P>(
  preview: P,
  checkedAt: number,
  refreshing: boolean,
): ReferencePreviewView<P> {
  return { status: 'ready', preview, checkedAt, refreshing };
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const DEFAULT_DEPS: LinearPreviewStoreDeps = {
  now: () => Date.now(),
  storage: browserStorage,
};

export function linearPreviewKey(request: LinearIssuePreviewRequest): string {
  return `${request.workspaceSlug ?? '*'}/${request.identifier}`;
}

function issueRequestOf(
  request: LinearIssuePreviewRequest,
): IssueReferenceRequest {
  return request.workspaceSlug === undefined
    ? { identifier: request.identifier }
    : { identifier: request.identifier, site: request.workspaceSlug };
}

export function githubPreviewKey(target: GitHubPreviewTarget): string {
  return `github:${gitHubPreviewTargetKey(target)}`;
}

export function githubOriginKey(origin: GitHubReferenceOrigin): string | null {
  return origin.kind === 'worktree'
    ? `${origin.projectId}\0${origin.worktreeId}`
    : null;
}

function providerOf(entry: unknown): ReferencePreviewProvider {
  if (typeof entry !== 'object' || entry === null) return LINEAR;
  const provider: unknown = Reflect.get(entry, 'provider');
  return typeof provider === 'string' ? provider : LINEAR;
}

function withoutRecordKeys(
  value: unknown,
  drop: (key: string) => boolean,
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const kept: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!drop(key)) kept[key] = item;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

function withoutProvider(
  raw: string,
  provider: ReferencePreviewProvider,
): string | null {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(parsed)) {
    if (provider === LINEAR && field === SCOPE_FIELD.linear) continue;
    if (provider === GITHUB && field === SCOPE_FIELD.github) continue;
    if (provider === LINEAR && field === 'catalog') continue;
    if (field === ISSUE_SCOPES_FIELD || field === ISSUE_CATALOGS_FIELD) {
      const kept = withoutRecordKeys(
        value,
        (key) => catalogProviderOf(key) === provider,
      );
      if (kept !== null) record[field] = kept;
      continue;
    }
    record[field] =
      field === 'entries' && Array.isArray(value)
        ? value.filter((entry: unknown) => providerOf(entry) !== provider)
        : value;
  }
  const entries = record.entries;
  const empty =
    Object.keys(record).every((field) => field === 'entries') &&
    (!Array.isArray(entries) || entries.length === 0);
  return empty ? null : JSON.stringify(record);
}

export function invalidateReferencePreviews(
  storage: Storage | null = browserStorage(),
  provider?: ReferencePreviewProvider,
): void {
  try {
    const stamp = `${Date.now()}:${Math.random()}`;
    storage?.setItem(
      REFERENCE_PREVIEW_RESET_KEY,
      provider === undefined ? stamp : `${provider}:${stamp}`,
    );
  } catch {}
  try {
    let rest: string | null = null;
    if (provider !== undefined) {
      try {
        const raw = storage?.getItem(REFERENCE_PREVIEW_STORAGE_KEY);
        rest = raw ? withoutProvider(raw, provider) : null;
      } catch {}
    }
    if (rest !== null) storage?.setItem(REFERENCE_PREVIEW_STORAGE_KEY, rest);
    else storage?.removeItem(REFERENCE_PREVIEW_STORAGE_KEY);
  } catch {}
  liveStoreResets.forEach((reset) => reset(provider));
}

const RESET_PROVIDER_RE = /^([a-z][a-z0-9-]{0,31}):/;

function resetProviderOf(
  value: string | null,
): ReferencePreviewProvider | undefined {
  return value === null ? undefined : RESET_PROVIDER_RE.exec(value)?.[1];
}

const isNullableString = (value: unknown): boolean =>
  value === null || typeof value === 'string';

const isBoundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && Array.from(value).length <= max;

function isIssuePreview(
  value: unknown,
  isPreviewUrl: (url: string) => boolean,
): value is LinearIssuePreview {
  if (typeof value !== 'object' || value === null) return false;
  const url: unknown = Reflect.get(value, 'url');
  return (
    typeof Reflect.get(value, 'identifier') === 'string' &&
    isBoundedText(
      Reflect.get(value, 'title'),
      LINEAR_ISSUE_TITLE_MAX_CODE_POINTS,
    ) &&
    typeof url === 'string' &&
    isPreviewUrl(url) &&
    typeof Reflect.get(value, 'updatedAt') === 'string' &&
    isNullableString(Reflect.get(value, 'description')) &&
    isNullableString(Reflect.get(value, 'status')) &&
    isNullableString(Reflect.get(value, 'assignee')) &&
    isNullableString(Reflect.get(value, 'project')) &&
    isAbsentOr(Reflect.get(value, 'statusType'), isLinearStatusType) &&
    isAbsentOr(Reflect.get(value, 'assigneeAvatarUrl'), isLinearAvatarUrl)
  );
}

function isAbsentOr(
  value: unknown,
  check: (value: unknown) => boolean,
): boolean {
  return value === undefined || value === null || check(value);
}

const GITHUB_ITEM_STATES: readonly unknown[] = ['open', 'closed', 'merged'];
const GITHUB_ITEM_TYPES: readonly unknown[] = ['pull', 'issue'];

function isGitHubPreview(value: unknown): value is GitHubPreview {
  if (typeof value !== 'object' || value === null) return false;
  const field = (name: string): unknown => Reflect.get(value, name);
  const url = field('url');
  const shared =
    isGitHubRepositoryName(field('owner'), field('repository')) &&
    typeof url === 'string' &&
    url.startsWith('https://github.com/') &&
    typeof field('updatedAt') === 'string' &&
    isNullableString(field('description'));
  if (!shared) return false;
  switch (field('kind')) {
    case 'item':
      return (
        isGitHubItemNumber(field('number')) &&
        GITHUB_ITEM_TYPES.includes(field('itemType')) &&
        isBoundedText(field('title'), GITHUB_TITLE_MAX_CODE_POINTS) &&
        GITHUB_ITEM_STATES.includes(field('state')) &&
        typeof field('draft') === 'boolean' &&
        isNullableString(field('author')) &&
        (field('authorAvatarUrl') == null ||
          isGitHubAvatarUrl(field('authorAvatarUrl'))) &&
        (field('pull') === undefined ||
          parseGitHubPullPreviewFacts(field('pull')) !== null)
      );
    case 'repository':
      return (
        isBoundedText(field('fullName'), GITHUB_TITLE_MAX_CODE_POINTS) &&
        typeof field('private') === 'boolean' &&
        typeof field('archived') === 'boolean'
      );
    default:
      return false;
  }
}

function targetOf(preview: GitHubPreview): GitHubPreviewTarget {
  return preview.kind === 'item'
    ? {
        kind: 'item',
        owner: preview.owner,
        repository: preview.repository,
        number: preview.number,
      }
    : {
        kind: 'repository',
        owner: preview.owner,
        repository: preview.repository,
      };
}

function parseCachedEntry(
  value: unknown,
  sourceOf: (provider: string) => IssuePreviewSource | undefined,
): CachedEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const scope: unknown = Reflect.get(value, 'scope');
  const key: unknown = Reflect.get(value, 'key');
  const checkedAt: unknown = Reflect.get(value, 'checkedAt');
  const usedAt: unknown = Reflect.get(value, 'usedAt');
  const preview: unknown = Reflect.get(value, 'preview');
  const provider: unknown = Reflect.get(value, 'provider');
  if (
    typeof scope !== 'string' ||
    typeof key !== 'string' ||
    typeof checkedAt !== 'number' ||
    typeof usedAt !== 'number'
  ) {
    return null;
  }
  const fields: EntryFields = { scope, key, checkedAt, usedAt };
  if (provider === GITHUB) {
    return isGitHubPreview(preview) &&
      githubPreviewKey(targetOf(preview)) === key
      ? { ...fields, provider: GITHUB, preview }
      : null;
  }
  if (provider !== undefined && typeof provider !== 'string') return null;
  const id = provider ?? LINEAR;
  const source = sourceOf(id);
  if (
    source === undefined ||
    (id !== LINEAR && !key.startsWith(`${id}:`)) ||
    !isIssuePreview(preview, source.isPreviewUrl)
  ) {
    return null;
  }
  return { ...fields, provider: source.id, preview };
}

function parseForeignEntry(
  value: unknown,
  isForeign: (provider: string) => boolean,
): ForeignEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const provider: unknown = Reflect.get(value, 'provider');
  const scope: unknown = Reflect.get(value, 'scope');
  const key: unknown = Reflect.get(value, 'key');
  const checkedAt: unknown = Reflect.get(value, 'checkedAt');
  const usedAt: unknown = Reflect.get(value, 'usedAt');
  const preview: unknown = Reflect.get(value, 'preview');
  if (
    typeof provider !== 'string' ||
    !isForeign(provider) ||
    typeof scope !== 'string' ||
    typeof key !== 'string' ||
    !key.startsWith(`${provider}:`) ||
    typeof checkedAt !== 'number' ||
    !Number.isFinite(checkedAt) ||
    typeof usedAt !== 'number' ||
    !Number.isFinite(usedAt) ||
    typeof preview !== 'object' ||
    preview === null
  ) {
    return null;
  }
  return { provider, checkedAt, usedAt, json: JSON.stringify(value) };
}

function parseSavedCatalog(
  value: unknown,
  isKeyPrefix: (value: string) => boolean,
): SavedCatalog | null {
  if (typeof value !== 'object' || value === null) return null;
  const scope: unknown = Reflect.get(value, 'scope');
  const keys: unknown = Reflect.get(value, 'keys');
  const checkedAt: unknown = Reflect.get(value, 'checkedAt');
  if (
    typeof scope !== 'string' ||
    typeof checkedAt !== 'number' ||
    !Number.isFinite(checkedAt) ||
    !Array.isArray(keys) ||
    keys.length > LINEAR_PREVIEW_CACHE_LIMITS.maxTeamKeys ||
    !keys.every((key) => typeof key === 'string' && isKeyPrefix(key))
  ) {
    return null;
  }
  return { scope, keys, checkedAt };
}

function savedRecordOf(record: object, field: string): [string, unknown][] {
  const saved: unknown = Reflect.get(record, field);
  return typeof saved === 'object' && saved !== null && !Array.isArray(saved)
    ? Object.entries(saved)
    : [];
}

const savedScopeOf = (record: object, field: string): string | null => {
  const saved: unknown = Reflect.get(record, field);
  return typeof saved === 'string' ? saved : null;
};

type ProviderResult<P> =
  | {
      readonly status: 'ok';
      readonly scope: string;
      readonly preview: P;
      readonly fetchedAt?: number;
    }
  | { readonly status: 'disconnected' }
  | { readonly status: 'unavailable'; readonly scope: string }
  | { readonly status: 'rate-limited'; readonly retryAfterMs: number | null }
  | { readonly status: 'failed' };

interface PartitionState {
  readonly provider: ReferencePreviewProvider;
  readonly freshMs: number;
  scope: string | null | undefined;
  generation: number;
  modeGeneration: number;
  presumed: boolean;
  readonly negative: Map<
    string,
    { retryAt: number; reason: 'unavailable' | 'failed' }
  >;
  pausedUntil: number;
  connectionPending: boolean;
  connectionKnown: boolean;
  confirmTimer: ReturnType<typeof setTimeout> | null;
  confirmRetryAt: number;
  savedScope: string | null;
}

interface Partition<T, P> {
  readonly state: PartitionState;
  readonly inflight: Map<string, Promise<P | null>>;
  readonly keyOf: (target: T) => string;
  readonly readScope: () => Promise<{
    readonly scope: string | null;
    readonly retryAfterMs?: number;
  }>;
  readonly read: (target: T) => Promise<ProviderResult<P>>;
  readonly entryOf: (fields: EntryFields, preview: P) => CachedEntry;
  readonly previewOf: (entry: CachedEntry) => P | null;
  readonly viewsOf: (
    state: LinearPreviewStoreState,
  ) => Readonly<Record<string, ReferencePreviewView<P>>>;
  readonly withViews: (
    views: Record<string, ReferencePreviewView<P>>,
    state: LinearPreviewStoreState,
  ) => Partial<LinearPreviewStoreState>;
}

interface OpenCatalogRead {
  readonly startedAt: number;
  readonly result: Promise<IssueKeyPrefixesResult | null>;
}

interface CatalogMachine {
  readonly key: string;
  readonly projectId: string | null;
  saved: SavedCatalog | null;
  carried: SavedCatalog | null;
  checkedAt: number;
  expiresAt: number;
  retryAt: number;
  pending: boolean;
  read: number;
  open: OpenCatalogRead | null;
  viewers: number;
  timer: ReturnType<typeof setTimeout> | null;
  retentionTimer: ReturnType<typeof setTimeout> | null;
  deadline: ReturnType<typeof setTimeout> | null;
}

interface IssuePartition extends Partition<
  IssueReferenceRequest,
  IssuePreviewData
> {
  readonly source: IssuePreviewSource;
  readonly machines: Map<string, CatalogMachine>;
  readonly catalogOf: (
    state: LinearPreviewStoreState,
    key: string,
  ) => IssueKeyCatalogState | undefined;
  readonly withCatalog: (
    state: LinearPreviewStoreState,
    key: string,
    catalog: IssueKeyCatalogState | undefined,
  ) => Partial<LinearPreviewStoreState>;
  readonly cleared: (
    state: LinearPreviewStoreState,
  ) => Partial<LinearPreviewStoreState>;
}

const newCatalogMachine = (
  key: string,
  projectId: string | null,
): CatalogMachine => ({
  key,
  projectId,
  saved: null,
  carried: null,
  checkedAt: 0,
  expiresAt: 0,
  retryAt: 0,
  pending: false,
  read: 0,
  open: null,
  viewers: 0,
  timer: null,
  retentionTimer: null,
  deadline: null,
});

const newPartitionState = (
  provider: ReferencePreviewProvider,
  freshMs: number,
): PartitionState => ({
  provider,
  freshMs,
  scope: undefined,
  generation: 0,
  modeGeneration: 0,
  presumed: false,
  negative: new Map(),
  pausedUntil: 0,
  connectionPending: false,
  connectionKnown: false,
  confirmTimer: null,
  confirmRetryAt: 0,
  savedScope: null,
});

const NO_ISSUE_VIEWS: Readonly<Record<string, IssuePreviewStoreView>> = {};
const ISSUE_PROVIDER_ID_RE = ISSUE_TRACKER_ID_PATTERN;

export function createLinearPreviewStore(
  client: CanopyClient,
  deps: LinearPreviewStoreDeps = DEFAULT_DEPS,
  options: LinearPreviewStoreOptions = {},
): ClientStore<LinearPreviewStoreState> {
  const limits = LINEAR_PREVIEW_CACHE_LIMITS;
  let entries: Map<string, CachedEntry> | null = null;
  let carriedIssueCatalogs = new Map<string, SavedCatalog>();
  let foreign: ForeignIssueCache = NO_FOREIGN_CACHE;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let touchTimer: ReturnType<typeof setTimeout> | null = null;
  let dispose = (): void => undefined;
  let originRetentionTimer: ReturnType<typeof setTimeout> | null = null;
  const originsRequested = new Set<string>();
  const originsPending = new Map<string, number>();
  const originCache = new Map<string, SavedGitHubOrigin>();
  const rememberOrigin = (entry: SavedGitHubOrigin): string | undefined => {
    originCache.delete(entry.key);
    originCache.set(entry.key, entry);
    let evicted: string | undefined;
    while (originCache.size > limits.maxEntries) {
      const oldest = originCache.keys().next().value;
      if (oldest === undefined) break;
      originCache.delete(oldest);
      evicted = oldest;
    }
    return evicted;
  };
  interface VisibleEntry {
    readonly partition: PartitionState;
    readonly load: () => Promise<unknown>;
    readonly view: () => ReferencePreviewView<unknown> | undefined;
    count: number;
    timer: ReturnType<typeof setTimeout> | null;
    recheck: ReturnType<typeof setTimeout> | null;
    attempted: boolean;
  }
  const visible = new Map<string, VisibleEntry>();
  const pending: string[] = [];
  const demanded = new Set<string>();
  const passive = new Map<string, PartitionState>();
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  let resumeAt = 0;
  const clearVisibleTimers = (entry: VisibleEntry): void => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    if (entry.recheck !== null) clearTimeout(entry.recheck);
    entry.timer = null;
    entry.recheck = null;
  };

  const newIssuePartition = (source: IssuePreviewSource): IssuePartition => {
    const id = source.id;
    const legacy = id === LINEAR;
    const machines = new Map<string, CatalogMachine>();
    if (!source.perProject) machines.set(id, newCatalogMachine(id, null));
    return {
      state: newPartitionState(id, source.freshMs),
      inflight: new Map(),
      keyOf: (request) => issuePreviewKey(id, request),
      readScope: source.readScope,
      read: source.read,
      entryOf: (fields, preview) => ({ ...fields, provider: id, preview }),
      previewOf: (entry) =>
        !isGitHubEntry(entry) && entry.provider === id ? entry.preview : null,
      viewsOf: legacy
        ? (state) => state.views
        : (state) => state.issueViews[id] ?? NO_ISSUE_VIEWS,
      withViews: legacy
        ? (views) => ({ views })
        : (views, state) => ({
            issueViews: { ...state.issueViews, [id]: views },
          }),
      source,
      machines,
      catalogOf: legacy
        ? (state) => state.teamCatalog
        : (state, key) => state.issueCatalogs[key],
      withCatalog: legacy
        ? (_state, _key, catalog) => ({ teamCatalog: catalog ?? IDLE_CATALOG })
        : (state, key, catalog) => {
            const issueCatalogs = { ...state.issueCatalogs };
            if (catalog === undefined) delete issueCatalogs[key];
            else issueCatalogs[key] = catalog;
            return { issueCatalogs };
          },
      cleared: legacy
        ? (state) => ({
            views: {},
            teamCatalog: IDLE_CATALOG,
            epoch: state.epoch + 1,
          })
        : (state) => {
            const issueCatalogs = { ...state.issueCatalogs };
            for (const key of Object.keys(issueCatalogs)) {
              if (catalogProviderOf(key) === id) delete issueCatalogs[key];
            }
            return {
              issueViews: { ...state.issueViews, [id]: {} },
              issueCatalogs,
              issueEpochs: {
                ...state.issueEpochs,
                [id]: (state.issueEpochs[id] ?? 0) + 1,
              },
            };
          },
    };
  };

  const linearSource = linearPreviewSource(client);
  const linear = newIssuePartition(linearSource);
  const linearState = linear.state;
  const issuePartitions = new Map<string, IssuePartition>([[LINEAR, linear]]);
  for (const source of options.issueSources ?? []) {
    if (
      !ISSUE_PROVIDER_ID_RE.test(source.id) ||
      source.id === GITHUB ||
      issuePartitions.has(source.id)
    ) {
      throw new Error(`Invalid issue preview source: ${source.id}`);
    }
    issuePartitions.set(source.id, newIssuePartition(source));
  }
  const sourceOf = (provider: string): IssuePreviewSource | undefined =>
    issuePartitions.get(provider)?.source;
  const isForeign = (provider: string): boolean =>
    ISSUE_PROVIDER_ID_RE.test(provider) &&
    provider !== GITHUB &&
    !issuePartitions.has(provider);
  const linearMachine =
    linear.machines.get(LINEAR) ?? newCatalogMachine(LINEAR, null);
  const githubState = newPartitionState(GITHUB, limits.freshMs);
  const issueOf = (partition: PartitionState): IssuePartition | undefined =>
    partition === githubState
      ? undefined
      : issuePartitions.get(partition.provider);
  const modeOf = (partition: PartitionState): ReferenceEnrichmentMode =>
    referenceEnrichmentModeOf(enrichmentModes, partition.provider);

  const isRetained = (catalog: SavedCatalog): boolean =>
    deps.now() - catalog.checkedAt <= limits.retentionMs;

  const readSaved = (): SavedState => {
    const map = new Map<string, CachedEntry>();
    let scope: string | null = null;
    let githubScope: string | null = null;
    let catalog: SavedCatalog | null = null;
    const issueScopes = new Map<string, string>();
    const issueCatalogs = new Map<string, SavedCatalog>();
    const origins: SavedGitHubOrigin[] = [];
    const foreignEntries: ForeignEntry[] = [];
    const foreignScopes = new Map<string, string>();
    const foreignCatalogs = new Map<string, SavedCatalog>();
    try {
      const raw = deps.storage()?.getItem(REFERENCE_PREVIEW_STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (typeof parsed === 'object' && parsed !== null) {
        scope = savedScopeOf(parsed, SCOPE_FIELD.linear);
        githubScope = savedScopeOf(parsed, SCOPE_FIELD.github);
        catalog = parseSavedCatalog(
          Reflect.get(parsed, 'catalog'),
          linearSource.isKeyPrefix,
        );
        for (const [id, value] of savedRecordOf(parsed, ISSUE_SCOPES_FIELD)) {
          if (typeof value !== 'string') continue;
          if (id !== LINEAR && sourceOf(id)) issueScopes.set(id, value);
          else if (isForeign(id)) foreignScopes.set(id, value);
        }
        for (const [key, value] of savedRecordOf(
          parsed,
          ISSUE_CATALOGS_FIELD,
        ).slice(0, ISSUE_CATALOGS_MAX)) {
          const provider = catalogProviderOf(key);
          const source = sourceOf(provider);
          if (!source && isForeign(provider)) {
            const savedCatalog = parseSavedCatalog(value, isForeignKeyPrefix);
            if (savedCatalog && isRetained(savedCatalog)) {
              foreignCatalogs.set(key, savedCatalog);
            }
            continue;
          }
          if (!source || source.id === LINEAR) continue;
          const savedCatalog = parseSavedCatalog(value, source.isKeyPrefix);
          if (savedCatalog) issueCatalogs.set(key, savedCatalog);
        }
        const savedOrigins: unknown = Reflect.get(parsed, 'origins');
        if (Array.isArray(savedOrigins)) {
          for (const value of savedOrigins.slice(0, limits.maxEntries)) {
            if (typeof value !== 'object' || value === null) continue;
            const key: unknown = Reflect.get(value, 'key');
            const checkedAt: unknown = Reflect.get(value, 'checkedAt');
            const candidate: unknown = Reflect.get(value, 'repository');
            if (
              typeof key !== 'string' ||
              !isGitHubOriginKey(key) ||
              typeof checkedAt !== 'number' ||
              !Number.isFinite(checkedAt) ||
              checkedAt < 0 ||
              checkedAt > deps.now() ||
              deps.now() - checkedAt > limits.retentionMs
            )
              continue;
            let repository: GitHubRepositoryName | null = null;
            if (candidate !== null) {
              if (typeof candidate !== 'object' || candidate === null) continue;
              const owner: unknown = Reflect.get(candidate, 'owner');
              const name: unknown = Reflect.get(candidate, 'repository');
              if (
                typeof owner !== 'string' ||
                typeof name !== 'string' ||
                !isGitHubRepositoryName(owner, name)
              )
                continue;
              repository = { owner, repository: name };
            }
            origins.push({ key, repository, checkedAt });
          }
        }
        const list: unknown = Reflect.get(parsed, 'entries');
        if (Array.isArray(list)) {
          let dropped = false;
          for (const value of list) {
            const other = parseForeignEntry(value, isForeign);
            if (other) {
              if (
                map.size + foreignEntries.length < limits.maxEntries &&
                deps.now() - other.checkedAt <= limits.retentionMs
              ) {
                foreignEntries.push(other);
              } else {
                dropped = true;
              }
              continue;
            }
            const entry = parseCachedEntry(value, sourceOf);
            if (
              map.size + foreignEntries.length < limits.maxEntries &&
              entry &&
              deps.now() - entry.checkedAt <= limits.retentionMs
            ) {
              map.set(entry.key, entry);
            } else {
              dropped = true;
            }
          }
          if (dropped) schedulePersist();
        }
      }
    } catch {}
    linearState.savedScope = scope;
    githubState.savedScope = githubScope;
    linearMachine.carried = catalog;
    carriedIssueCatalogs = issueCatalogs;
    foreign = {
      entries: foreignEntries,
      scopes: foreignScopes,
      catalogs: foreignCatalogs,
    };
    for (const issue of issuePartitions.values()) {
      if (issue === linear) continue;
      issue.state.savedScope = issueScopes.get(issue.source.id) ?? null;
      for (const machine of issue.machines.values()) {
        machine.carried = issueCatalogs.get(machine.key) ?? null;
      }
    }
    origins.forEach(rememberOrigin);
    return {
      scope,
      githubScope,
      issueScopes,
      entries: map,
      catalog,
      issueCatalogs,
      origins,
    };
  };

  const cacheEntries = (): Map<string, CachedEntry> => {
    entries ??= readSaved().entries;
    return entries;
  };

  const scopeOf = (partition: PartitionState): string | null =>
    partition.scope === undefined ? partition.savedScope : partition.scope;

  const savedIssueCatalogs = (
    fits: (json: string) => boolean,
  ): string | null => {
    const kept = new Map(
      Array.from(foreign.catalogs).filter(([, catalog]) => isRetained(catalog)),
    );
    for (const issue of issuePartitions.values()) {
      if (issue === linear) continue;
      const scope = scopeOf(issue.state);
      if (scope === null) continue;
      const own = new Map<string, SavedCatalog>();
      for (const [key, catalog] of carriedIssueCatalogs) {
        if (
          catalogProviderOf(key) === issue.source.id &&
          !issue.machines.has(key)
        ) {
          own.set(key, catalog);
        }
      }
      for (const machine of issue.machines.values()) {
        const catalog =
          issue.state.scope === undefined ? machine.carried : machine.saved;
        if (catalog) own.set(machine.key, catalog);
      }
      own.forEach((catalog, key) => {
        if (catalog.scope === scope) kept.set(key, catalog);
      });
    }
    const parts: string[] = [];
    for (const [key, catalog] of Array.from(kept)
      .sort((left, right) => right[1].checkedAt - left[1].checkedAt)
      .slice(0, ISSUE_CATALOGS_MAX)) {
      const part = `${JSON.stringify(key)}:${JSON.stringify(catalog)}`;
      if (fits(part)) parts.push(part);
    }
    return parts.length > 0 ? `{${parts.join(',')}}` : null;
  };

  const flush = (): void => {
    writeTimer = null;
    if (touchTimer !== null) clearTimeout(touchTimer);
    touchTimer = null;
    const cached = cacheEntries();
    let head = '';
    const linearScope = scopeOf(linearState);
    if (linearScope !== null) {
      head += `"${SCOPE_FIELD.linear}":${JSON.stringify(linearScope)},`;
    }
    const githubScope = scopeOf(githubState);
    if (githubScope !== null) {
      head += `"${SCOPE_FIELD.github}":${JSON.stringify(githubScope)},`;
    }
    const issueScopes: Record<string, string> = Object.fromEntries(
      foreign.scopes,
    );
    for (const issue of issuePartitions.values()) {
      const scope = issue === linear ? null : scopeOf(issue.state);
      if (scope !== null) issueScopes[issue.source.id] = scope;
    }
    if (Object.keys(issueScopes).length > 0) {
      head += `"${ISSUE_SCOPES_FIELD}":${JSON.stringify(issueScopes)},`;
    }
    const catalog =
      linearState.scope === undefined
        ? linearMachine.carried
        : linearMachine.saved;
    let catalogChars = 0;
    const fitsCatalog = (json: string): boolean => {
      if (catalogChars + json.length > limits.maxCatalogChars) return false;
      catalogChars += json.length;
      return true;
    };
    const linearCatalog =
      catalog && catalog.scope === linearScope ? JSON.stringify(catalog) : null;
    let tail =
      linearCatalog !== null && fitsCatalog(linearCatalog)
        ? `,"catalog":${linearCatalog}`
        : '';
    const origins = Array.from(originCache.values()).filter(
      (entry) => deps.now() - entry.checkedAt <= limits.retentionMs,
    );
    if (origins.length > 0) tail += `,"origins":${JSON.stringify(origins)}`;
    const issueCatalogs = savedIssueCatalogs(fitsCatalog);
    if (issueCatalogs !== null) {
      tail += `,"${ISSUE_CATALOGS_FIELD}":${issueCatalogs}`;
    }
    const ordered = [
      ...Array.from(cached.values(), (entry) => ({
        usedAt: entry.usedAt,
        json: (): string => JSON.stringify(entry),
      })),
      ...foreign.entries
        .filter((entry) => deps.now() - entry.checkedAt <= limits.retentionMs)
        .map((entry) => ({
          usedAt: entry.usedAt,
          json: (): string => entry.json,
        })),
    ].sort((left, right) => right.usedAt - left.usedAt);
    const parts: string[] = [];
    let size = head.length + tail.length + '{"entries":[]}'.length;
    for (const entry of ordered.slice(0, limits.maxEntries)) {
      const part = entry.json();
      if (size + part.length + 1 > limits.maxSerializedChars) break;
      parts.push(part);
      size += part.length + 1;
    }
    try {
      const storage = deps.storage();
      if (
        head === '' &&
        tail === '' &&
        parts.length === 0 &&
        storage?.getItem(REFERENCE_PREVIEW_STORAGE_KEY) === null
      ) {
        return;
      }
      storage?.setItem(
        REFERENCE_PREVIEW_STORAGE_KEY,
        `{${head}"entries":[${parts.join(',')}]${tail}}`,
      );
    } catch {}
  };

  const schedulePersist = (): void => {
    writeTimer ??= setTimeout(flush, WRITE_DELAY_MS);
  };

  const touch = (key: string): void => {
    const entry = cacheEntries().get(key);
    const now = deps.now();
    if (!entry || now - entry.usedAt < TOUCH_INTERVAL_MS) return;
    entry.usedAt = now;
    if (writeTimer === null) {
      touchTimer ??= setTimeout(flush, TOUCH_WRITE_DELAY_MS);
    }
  };

  const store: ClientStore<LinearPreviewStoreState> =
    create<LinearPreviewStoreState>((set, get) => {
      const github: Partition<GitHubPreviewTarget, GitHubPreview> = {
        state: githubState,
        inflight: new Map(),
        keyOf: githubPreviewKey,
        readScope: () => client.query('referencePreview.githubScope', {}),
        read: (target) => client.query('referencePreview.github', target),
        entryOf: (fields, preview) => ({
          ...fields,
          provider: GITHUB,
          preview,
        }),
        previewOf: (entry) => (isGitHubEntry(entry) ? entry.preview : null),
        viewsOf: (state) => state.githubViews,
        withViews: (views) => ({ githubViews: views }),
      };

      const setView = <T, P>(
        partition: Partition<T, P>,
        key: string,
        view: ReferencePreviewView<P>,
      ): void =>
        set((state) => {
          const views: Record<string, ReferencePreviewView<P>> = {
            ...partition.viewsOf(state),
          };
          delete views[key];
          views[key] = view;
          if (view.status === 'ready') {
            if (Object.keys(views).length > 2 * limits.maxEntries) {
              const map = cacheEntries();
              trim(
                views,
                (other, current) =>
                  current.status === 'ready' && !map.has(other),
              );
            }
          } else {
            trim(views, (_, current) => current.status !== 'ready');
          }
          return partition.withViews(views, state);
        });

      const trim = <P>(
        views: Record<string, ReferencePreviewView<P>>,
        bounded: (key: string, view: ReferencePreviewView<P>) => boolean,
      ): void => {
        const keys = Object.entries(views)
          .filter(([key, view]) => bounded(key, view))
          .map(([key]) => key);
        const excess = keys.length - limits.maxEntries;
        if (excess <= 0) return;
        const offscreen = keys.filter((key) => !visible.has(key));
        const onscreen = keys.filter((key) => visible.has(key));
        for (const old of [...offscreen, ...onscreen].slice(0, excess)) {
          delete views[old];
        }
      };

      const withoutShown = <T, P>(
        partition: Partition<T, P>,
        keys: readonly string[],
        state: LinearPreviewStoreState,
      ): Partial<LinearPreviewStoreState> | null => {
        const current = partition.viewsOf(state);
        const shown = keys.filter((key) => current[key]?.status === 'ready');
        if (shown.length === 0) return null;
        const views: Record<string, ReferencePreviewView<P>> = { ...current };
        for (const key of shown) delete views[key];
        return partition.withViews(views, state);
      };

      const remember = (entry: CachedEntry): void => {
        const map = cacheEntries();
        map.set(entry.key, entry);
        if (map.size <= limits.maxEntries) return;
        const evicted = Array.from(map.values())
          .sort((left, right) => left.usedAt - right.usedAt)
          .slice(0, map.size - limits.maxEntries);
        for (const stale of evicted) map.delete(stale.key);
        const keysOf = (provider: string): string[] =>
          evicted
            .filter((stale) => stale.provider === provider)
            .map((stale) => stale.key);
        const before = get();
        const affected =
          withoutShown(github, keysOf(GITHUB), before) !== null ||
          Array.from(issuePartitions.values()).some(
            (issue) =>
              withoutShown(issue, keysOf(issue.source.id), before) !== null,
          );
        if (!affected) return;
        set((state) => {
          let next = state;
          let patch: Partial<LinearPreviewStoreState> = {};
          const apply = (
            change: Partial<LinearPreviewStoreState> | null,
          ): void => {
            if (change === null) return;
            patch = { ...patch, ...change };
            next = { ...next, ...change };
          };
          apply(withoutShown(github, keysOf(GITHUB), next));
          issuePartitions.forEach((issue) =>
            apply(withoutShown(issue, keysOf(issue.source.id), next)),
          );
          return patch;
        });
      };

      const clearMachineTimers = (machine: CatalogMachine): void => {
        if (machine.timer !== null) clearTimeout(machine.timer);
        machine.timer = null;
        if (machine.retentionTimer !== null) {
          clearTimeout(machine.retentionTimer);
        }
        machine.retentionTimer = null;
        if (machine.deadline !== null) clearTimeout(machine.deadline);
        machine.deadline = null;
      };

      const resetMachine = (machine: CatalogMachine): void => {
        machine.saved = null;
        machine.carried = null;
        machine.checkedAt = 0;
        machine.expiresAt = 0;
        machine.retryAt = 0;
        machine.pending = false;
        machine.open = null;
        clearMachineTimers(machine);
      };

      const resetPartition = (partition: PartitionState): void => {
        partition.generation += 1;
        partition.scope = undefined;
        partition.presumed = false;
        partition.negative.clear();
        partition.pausedUntil = 0;
        partition.connectionPending = false;
        partition.connectionKnown = false;
        if (partition.confirmTimer !== null) {
          clearTimeout(partition.confirmTimer);
        }
        partition.confirmTimer = null;
        partition.confirmRetryAt = 0;
        partition.savedScope = null;
        for (const [key, entry] of Array.from(visible)) {
          if (entry.partition !== partition) continue;
          clearVisibleTimers(entry);
          visible.delete(key);
          const index = pending.indexOf(key);
          if (index >= 0) pending.splice(index, 1);
        }
        for (const [key, owner] of Array.from(passive)) {
          if (owner === partition) passive.delete(key);
        }
        if (entries) {
          let dropped = false;
          for (const [key, entry] of Array.from(entries)) {
            if (entry.provider === partition.provider) {
              entries.delete(key);
              dropped = true;
            }
          }
          if (dropped) schedulePersist();
        }
        const issue = issueOf(partition);
        if (issue) {
          for (const key of Array.from(issue.inflight.keys()))
            demanded.delete(key);
          issue.inflight.clear();
          issue.machines.forEach(resetMachine);
          for (const key of Array.from(carriedIssueCatalogs.keys())) {
            if (catalogProviderOf(key) === partition.provider) {
              carriedIssueCatalogs.delete(key);
            }
          }
          set((state) => issue.cleared(state));
        } else {
          for (const key of Array.from(github.inflight.keys()))
            demanded.delete(key);
          github.inflight.clear();
          set((state) => ({
            githubViews: {},
            githubConnected: false,
            githubEpoch: state.githubEpoch + 1,
          }));
        }
        pump();
      };

      const forgetForeign = (drop: (provider: string) => boolean): void => {
        foreign = {
          entries: foreign.entries.filter((entry) => !drop(entry.provider)),
          scopes: new Map(
            Array.from(foreign.scopes).filter(([id]) => !drop(id)),
          ),
          catalogs: new Map(
            Array.from(foreign.catalogs).filter(
              ([key]) => !drop(catalogProviderOf(key)),
            ),
          ),
        };
      };

      const reset = (provider: ReferencePreviewProvider | undefined): void => {
        if (provider === undefined) {
          entries = null;
          foreign = NO_FOREIGN_CACHE;
          issuePartitions.forEach((issue) => resetPartition(issue.state));
          resetPartition(githubState);
          return;
        }
        if (provider === GITHUB) {
          resetPartition(githubState);
          return;
        }
        const issue = issuePartitions.get(provider);
        if (issue) resetPartition(issue.state);
        else forgetForeign((id) => id === provider);
      };

      const adoptScope = (
        partition: PartitionState,
        next: string | null,
      ): void => {
        const disowned =
          (partition.presumed ||
            (partition.scope !== undefined && partition.scope !== null)) &&
          partition.scope !== next;
        if (disowned) {
          invalidateReferencePreviews(deps.storage(), partition.provider);
        }
        if (partition.scope !== undefined && partition.scope !== next) {
          resetPartition(partition);
        }
        partition.scope = next;
        partition.presumed = false;
        let dropped = false;
        for (const [key, entry] of Array.from(cacheEntries())) {
          if (entry.provider === partition.provider && entry.scope !== next) {
            cacheEntries().delete(key);
            dropped = true;
          }
        }
        if (dropped || (disowned && next !== null)) schedulePersist();
      };

      const cached = <T, P>(
        partition: Partition<T, P>,
        key: string,
      ): { readonly preview: P; readonly checkedAt: number } | null => {
        const entry = cacheEntries().get(key);
        if (!entry) return null;
        const preview = partition.previewOf(entry);
        if (preview === null) return null;
        if (deps.now() - entry.checkedAt > limits.retentionMs) {
          cacheEntries().delete(key);
          schedulePersist();
          return null;
        }
        return { preview, checkedAt: entry.checkedAt };
      };

      const run = async <T, P>(
        partition: Partition<T, P>,
        target: T,
        key: string,
        passiveRead: boolean,
      ): Promise<P | null> => {
        const own = partition.state;
        const scopeGeneration = own.generation;
        const modeGeneration = own.modeGeneration;
        const identity = await partition.readScope().catch(() => null);
        if (
          scopeGeneration !== own.generation ||
          modeGeneration !== own.modeGeneration ||
          modeOf(own) === 'off' ||
          (passiveRead && modeOf(own) !== 'replace' && !demanded.has(key))
        )
          return null;
        if (!identity) {
          own.negative.set(key, {
            retryAt: deps.now() + limits.negativeMs,
            reason: 'failed',
          });
          const entry = cached(partition, key);
          setView(
            partition,
            key,
            entry
              ? readyView(entry.preview, entry.checkedAt, false)
              : { status: 'unavailable', reason: 'failed' },
          );
          return entry?.preview ?? null;
        }
        const current = identity.scope;
        adoptScope(own, current);
        if (current === null) {
          setView(partition, key, {
            status: 'unavailable',
            reason: 'disconnected',
          });
          return null;
        }
        const readGeneration = own.generation;
        const entry = cached(partition, key);
        const blocked = own.negative.get(key);
        if (
          entry &&
          (deps.now() - entry.checkedAt <= own.freshMs ||
            (blocked && blocked.retryAt > deps.now()))
        ) {
          setView(
            partition,
            key,
            readyView(entry.preview, entry.checkedAt, false),
          );
          return entry.preview;
        }
        if (blocked && blocked.retryAt > deps.now()) {
          setView(partition, key, {
            status: 'unavailable',
            reason: blocked.reason,
          });
          return null;
        }
        const stale = (refreshing: boolean): ReferencePreviewView<P> =>
          entry
            ? readyView(entry.preview, entry.checkedAt, refreshing)
            : { status: 'unavailable', reason: 'failed' };
        if (deps.now() < own.pausedUntil) {
          setView(partition, key, stale(false));
          return entry?.preview ?? null;
        }
        setView(partition, key, entry ? stale(true) : { status: 'loading' });
        const result = await partition
          .read(target)
          .catch((): ProviderResult<P> => ({ status: 'failed' }));
        if (
          readGeneration !== own.generation ||
          modeGeneration !== own.modeGeneration ||
          modeOf(own) === 'off'
        )
          return null;
        if (result.status === 'ok' || result.status === 'unavailable') {
          if (result.scope !== current) {
            resetPartition(own);
            return null;
          }
        }
        switch (result.status) {
          case 'ok': {
            const now = deps.now();
            const acquiredAt =
              own.provider === GITHUB && result.fetchedAt !== undefined
                ? result.fetchedAt
                : now;
            if (
              typeof acquiredAt !== 'number' ||
              !Number.isFinite(acquiredAt) ||
              acquiredAt < 0 ||
              acquiredAt > now ||
              now - acquiredAt > limits.retentionMs
            ) {
              setView(partition, key, stale(false));
              return entry?.preview ?? null;
            }
            const latest = cached(partition, key);
            if (latest && latest.checkedAt > acquiredAt) {
              setView(
                partition,
                key,
                readyView(latest.preview, latest.checkedAt, false),
              );
              return latest.preview;
            }
            remember(
              partition.entryOf(
                { scope: current, key, checkedAt: acquiredAt, usedAt: now },
                result.preview,
              ),
            );
            own.negative.delete(key);
            schedulePersist();
            setView(
              partition,
              key,
              readyView(result.preview, acquiredAt, false),
            );
            return result.preview;
          }
          case 'disconnected':
            invalidateReferencePreviews(deps.storage(), own.provider);
            setView(partition, key, {
              status: 'unavailable',
              reason: 'disconnected',
            });
            return null;
          case 'unavailable':
            if (cacheEntries().delete(key)) schedulePersist();
            own.negative.set(key, {
              retryAt: deps.now() + limits.negativeMs,
              reason: 'unavailable',
            });
            setView(partition, key, {
              status: 'unavailable',
              reason: 'unavailable',
            });
            return null;
          default: {
            const retryAfterMs =
              (result.status === 'rate-limited' ? result.retryAfterMs : null) ??
              limits.negativeMs;
            if (result.status === 'rate-limited') {
              own.pausedUntil = Math.max(
                own.pausedUntil,
                deps.now() + retryAfterMs,
              );
            }
            own.negative.set(key, {
              retryAt: deps.now() + retryAfterMs,
              reason: 'failed',
            });
            setView(partition, key, stale(false));
            return entry?.preview ?? null;
          }
        }
      };

      let providerResetPending = false;
      const onStorage = (event: StorageEvent): void => {
        if (event.key === null) {
          reset(undefined);
        } else if (event.key === REFERENCE_PREVIEW_RESET_KEY) {
          const provider = resetProviderOf(event.newValue);
          providerResetPending = provider !== undefined;
          reset(provider);
        } else if (event.key === REFERENCE_PREVIEW_STORAGE_KEY) {
          if (event.newValue === null) {
            if (providerResetPending) {
              providerResetPending = false;
              return;
            }
            reset(undefined);
            return;
          }
          const local = entries;
          const saved = readSaved();
          entries = saved.entries;
          issuePartitions.forEach((issue) => {
            issue.machines.forEach((machine) => {
              const incoming =
                issue === linear
                  ? saved.catalog
                  : (saved.issueCatalogs.get(machine.key) ?? null);
              if (
                incoming &&
                incoming.scope === issue.state.scope &&
                incoming.checkedAt > (machine.saved?.checkedAt ?? -Infinity)
              ) {
                machine.saved = incoming;
              }
            });
          });
          if (local && (writeTimer !== null || touchTimer !== null)) {
            const merged = saved.entries;
            local.forEach((entry, key) => {
              const other = merged.get(key);
              if (!other || other.checkedAt < entry.checkedAt) {
                merged.set(key, entry);
              } else if (other.checkedAt === entry.checkedAt) {
                other.usedAt = Math.max(other.usedAt, entry.usedAt);
              }
            });
          }
        }
      };

      const catalogNow = (
        issue: IssuePartition,
        machine: CatalogMachine,
      ): IssueKeyCatalogState =>
        issue.catalogOf(get(), machine.key) ?? IDLE_CATALOG;

      const setCatalog = (
        issue: IssuePartition,
        machine: CatalogMachine,
        next: (current: IssueKeyCatalogState) => IssueKeyCatalogState,
      ): void =>
        set((state) =>
          issue.withCatalog(
            state,
            machine.key,
            next(issue.catalogOf(state, machine.key) ?? IDLE_CATALOG),
          ),
        );

      const retainedKeys = (
        issue: IssuePartition,
        machine: CatalogMachine,
      ): ReadonlySet<string> | null =>
        deps.now() - machine.checkedAt <= limits.retentionMs
          ? catalogNow(issue, machine).keys
          : null;

      const dropKeysAt = (
        issue: IssuePartition,
        machine: CatalogMachine,
        deadline: number,
      ): void => {
        if (machine.retentionTimer !== null) {
          clearTimeout(machine.retentionTimer);
        }
        const timerGeneration = issue.state.generation;
        machine.retentionTimer = setTimeout(
          () => {
            machine.retentionTimer = null;
            if (timerGeneration !== issue.state.generation) return;
            setCatalog(issue, machine, (catalog) => ({
              ...catalog,
              keys: null,
            }));
          },
          Math.max(0, deadline - deps.now()),
        );
      };

      const idleCatalogAt = (
        issue: IssuePartition,
        machine: CatalogMachine,
        deadline: number,
      ): void => {
        if (machine.timer !== null) clearTimeout(machine.timer);
        const timerGeneration = issue.state.generation;
        machine.timer = setTimeout(
          () => {
            machine.timer = null;
            if (timerGeneration !== issue.state.generation) return;
            setCatalog(issue, machine, (catalog) => ({
              status: 'idle',
              keys: retainedKeys(issue, machine),
              connected: catalog.connected,
              settled: catalog.settled,
            }));
          },
          Math.max(0, deadline - deps.now()),
        );
      };

      const applyCatalog = (
        issue: IssuePartition,
        machine: CatalogMachine,
        result: IssueKeyPrefixesResult | null,
      ): void => {
        const own = issue.state;
        const now = deps.now();
        if (result === null) {
          machine.retryAt = now + limits.negativeMs;
          setCatalog(issue, machine, (catalog) => ({
            status: 'unavailable',
            keys: retainedKeys(issue, machine),
            connected: catalog.connected,
            settled: true,
          }));
          idleCatalogAt(issue, machine, machine.retryAt);
          return;
        }
        if (result.status === 'excluded') {
          machine.retryAt = now + own.freshMs;
          setCatalog(issue, machine, (catalog) => ({
            status: 'excluded',
            keys: null,
            connected: catalog.connected,
            settled: true,
          }));
          idleCatalogAt(issue, machine, machine.retryAt);
          return;
        }
        if (result.status === 'disconnected') {
          if (
            catalogNow(issue, machine).connected ||
            (own.scope !== undefined && own.scope !== null)
          ) {
            invalidateReferencePreviews(deps.storage(), own.provider);
          }
          adoptScope(own, null);
          machine.retryAt = now + own.freshMs;
          setCatalog(issue, machine, () => ({
            status: 'unavailable',
            keys: null,
            connected: false,
            settled: true,
          }));
          return;
        }
        adoptScope(own, result.scope);
        if (result.status === 'ok') {
          machine.checkedAt = Math.min(result.fetchedAt, now);
          machine.expiresAt = machine.checkedAt + own.freshMs;
          dropKeysAt(issue, machine, machine.checkedAt + limits.retentionMs);
          machine.saved = {
            scope: result.scope,
            keys: result.keys,
            checkedAt: machine.checkedAt,
          };
          schedulePersist();
          setCatalog(issue, machine, () => ({
            status: 'ready',
            keys: new Set(result.keys),
            connected: true,
            settled: true,
          }));
          idleCatalogAt(issue, machine, machine.expiresAt);
          return;
        }
        machine.retryAt =
          now +
          ((result.status === 'rate-limited' ? result.retryAfterMs : null) ??
            limits.negativeMs);
        setCatalog(issue, machine, () => ({
          status: 'unavailable',
          keys: retainedKeys(issue, machine),
          connected: true,
          settled: true,
        }));
        idleCatalogAt(issue, machine, machine.retryAt);
      };

      const ensureConnection = <T, P>(
        partition: Partition<T, P>,
        publish: (connected: boolean) => void,
        onDisowned?: () => void,
      ): void => {
        const own = partition.state;
        if (modeOf(own) === 'off') return;
        const retryConnectionAt = (deadline: number): void => {
          own.confirmRetryAt = deadline;
          const generation = own.generation;
          const modeGeneration = own.modeGeneration;
          own.confirmTimer ??= setTimeout(
            () => {
              own.confirmTimer = null;
              if (
                generation !== own.generation ||
                modeGeneration !== own.modeGeneration ||
                modeOf(own) === 'off'
              )
                return;
              own.confirmRetryAt = 0;
              own.connectionKnown = false;
              ensureConnection(partition, publish, onDisowned);
            },
            Math.max(0, deadline - deps.now()),
          );
        };
        if (own.connectionKnown && own.confirmRetryAt > 0) {
          retryConnectionAt(own.confirmRetryAt);
          return;
        }
        if (own.connectionPending || own.connectionKnown) return;
        own.connectionPending = true;
        const connectionGeneration = own.generation;
        const connectionModeGeneration = own.modeGeneration;
        void partition
          .readScope()
          .catch(() => null)
          .then((identity) => {
            if (
              connectionGeneration !== own.generation ||
              connectionModeGeneration !== own.modeGeneration ||
              modeOf(own) === 'off'
            )
              return;
            own.connectionPending = false;
            if (!identity) {
              if (own.presumed) {
                retryConnectionAt(deps.now() + limits.negativeMs);
              }
              return;
            }
            if (
              own.presumed ||
              (own.scope !== undefined && identity.scope !== own.scope)
            ) {
              adoptScope(own, identity.scope);
            }
            own.connectionKnown = true;
            const connected = identity.scope !== null;
            publish(connected);
            const retryAfterMs = connected ? undefined : identity.retryAfterMs;
            if (
              typeof retryAfterMs === 'number' &&
              Number.isFinite(retryAfterMs) &&
              retryAfterMs > 0
            ) {
              retryConnectionAt(
                deps.now() + Math.min(retryAfterMs, own.freshMs),
              );
            }
            if (connected && connectionGeneration !== own.generation) {
              onDisowned?.();
            }
          });
      };

      const publishConnected = (
        issue: IssuePartition,
        connected: boolean,
      ): void =>
        set((state) => {
          let next = state;
          let patch: Partial<LinearPreviewStoreState> = {};
          issue.machines.forEach((machine) => {
            const change = issue.withCatalog(next, machine.key, {
              ...(issue.catalogOf(next, machine.key) ?? IDLE_CATALOG),
              connected,
            });
            patch = { ...patch, ...change };
            next = { ...next, ...change };
          });
          return patch;
        });

      const ensureCatalog = (
        issue: IssuePartition,
        machine: CatalogMachine,
      ): void => {
        const own = issue.state;
        if (modeOf(own) === 'off') return;
        ensureConnection(
          issue,
          (connected) => publishConnected(issue, connected),
          () =>
            issue.machines.forEach((other) => {
              if (other.viewers > 0 || !issue.source.perProject) {
                ensureCatalog(issue, other);
              }
            }),
        );
        if (machine.pending) return;
        const now = deps.now();
        const catalog = catalogNow(issue, machine);
        if (catalog.status === 'ready' && now < machine.expiresAt) {
          if (machine.timer === null) {
            idleCatalogAt(issue, machine, machine.expiresAt);
          }
          return;
        }
        if (
          (catalog.status === 'unavailable' || catalog.status === 'excluded') &&
          now < machine.retryAt
        ) {
          if (machine.timer === null) {
            idleCatalogAt(issue, machine, machine.retryAt);
          }
          return;
        }
        machine.pending = true;
        machine.read += 1;
        const read = machine.read;
        if (machine.timer !== null) clearTimeout(machine.timer);
        machine.timer = null;
        const catalogGeneration = own.generation;
        const catalogModeGeneration = own.modeGeneration;
        const current = (): boolean =>
          catalogGeneration === own.generation &&
          catalogModeGeneration === own.modeGeneration &&
          modeOf(own) !== 'off' &&
          issue.machines.get(machine.key) === machine &&
          machine.read === read;
        setCatalog(issue, machine, () => ({
          status: 'loading',
          keys: retainedKeys(issue, machine),
          connected: catalog.connected,
          settled: catalog.settled,
        }));
        if (machine.deadline !== null) clearTimeout(machine.deadline);
        machine.deadline = setTimeout(() => {
          machine.deadline = null;
          if (!current() || !machine.pending) return;
          machine.pending = false;
          applyCatalog(issue, machine, null);
        }, limits.catalogReadMs);
        void openCatalogRead(issue, machine).then((result) => {
          if (!current()) return;
          if (machine.deadline !== null) clearTimeout(machine.deadline);
          machine.deadline = null;
          machine.pending = false;
          applyCatalog(issue, machine, result);
        });
      };

      const openCatalogRead = (
        issue: IssuePartition,
        machine: CatalogMachine,
      ): OpenCatalogRead['result'] => {
        const known = machine.open;
        if (known && deps.now() - known.startedAt < issue.state.freshMs) {
          return known.result;
        }
        const open: OpenCatalogRead = {
          startedAt: deps.now(),
          result: issue.source
            .listKeyPrefixes(machine.projectId)
            .catch(() => null)
            .finally(() => {
              if (machine.open === open) machine.open = null;
            }),
        };
        machine.open = open;
        return open.result;
      };

      const restoredCatalog = (
        issue: IssuePartition,
        machine: CatalogMachine,
      ): IssueKeyCatalogState => {
        const scope = issue.state.scope;
        if (scope === undefined || scope === null) return IDLE_CATALOG;
        const catalog = machine.carried;
        const now = deps.now();
        if (!catalog || catalog.scope !== scope || !isRetained(catalog)) {
          return { ...IDLE_CATALOG, connected: true };
        }
        machine.saved = catalog;
        machine.checkedAt = Math.min(catalog.checkedAt, now);
        machine.expiresAt = machine.checkedAt + issue.state.freshMs;
        const fresh = now < machine.expiresAt;
        dropKeysAt(issue, machine, machine.checkedAt + limits.retentionMs);
        if (fresh) idleCatalogAt(issue, machine, machine.expiresAt);
        return {
          status: fresh ? 'ready' : 'idle',
          keys: new Set(catalog.keys),
          connected: true,
          settled: true,
        };
      };

      const machineFor = (
        issue: IssuePartition,
        projectId: string | null,
      ): CatalogMachine => {
        const project = issue.source.perProject ? projectId : null;
        const key = issueCatalogKey(issue.source.id, project);
        const known = issue.machines.get(key);
        if (known) {
          if (issue.source.perProject) {
            issue.machines.delete(key);
            issue.machines.set(key, known);
          }
          return known;
        }
        const machine = newCatalogMachine(key, project);
        machine.carried = carriedIssueCatalogs.get(key) ?? null;
        issue.machines.set(key, machine);
        while (issue.machines.size > PROJECT_CATALOGS_MAX) {
          const oldest = issue.machines.values().next().value;
          if (oldest === undefined) break;
          resetMachine(oldest);
          issue.machines.delete(oldest.key);
          set((state) => issue.withCatalog(state, oldest.key, undefined));
        }
        const restored = restoredCatalog(issue, machine);
        set((state) => issue.withCatalog(state, key, restored));
        return machine;
      };

      const ensureGitHubConnection = (): void =>
        ensureConnection(github, (connected) =>
          set({ githubConnected: connected }),
        );

      const scheduleOriginRetention = (): void => {
        if (originRetentionTimer !== null) clearTimeout(originRetentionTimer);
        originRetentionTimer = null;
        let deadline = Infinity;
        for (const entry of Array.from(originCache.values())) {
          deadline = Math.min(
            deadline,
            entry.checkedAt + limits.retentionMs + 1,
          );
        }
        if (!Number.isFinite(deadline)) return;
        originRetentionTimer = setTimeout(
          () => {
            originRetentionTimer = null;
            const githubOrigins = { ...get().githubOrigins };
            let expired = false;
            for (const entry of Array.from(originCache.values())) {
              if (deps.now() - entry.checkedAt <= limits.retentionMs) continue;
              originCache.delete(entry.key);
              delete githubOrigins[entry.key];
              originsRequested.delete(entry.key);
              expired = true;
            }
            if (expired) {
              set({ githubOrigins });
              schedulePersist();
            }
            scheduleOriginRetention();
          },
          Math.max(0, deadline - deps.now()),
        );
      };

      const ensureGitHubOrigin = (origin: GitHubReferenceOrigin): void => {
        if (modeOf(githubState) === 'off') return;
        const key = githubOriginKey(origin);
        if (
          key === null ||
          originsRequested.has(key) ||
          originsPending.has(key)
        )
          return;
        originsRequested.add(key);
        const originModeGeneration = githubState.modeGeneration;
        originsPending.set(key, originModeGeneration);
        void client
          .query('referencePreview.githubOrigin', origin)
          .catch(() => undefined)
          .then((result) => {
            if (
              originModeGeneration !== githubState.modeGeneration ||
              modeOf(githubState) === 'off'
            ) {
              if (originsPending.get(key) === originModeGeneration) {
                originsPending.delete(key);
                originsRequested.delete(key);
              }
              return;
            }
            originsPending.delete(key);
            if (result === undefined) {
              const retained = originCache.get(key);
              set((state) => ({
                githubOrigins: {
                  ...state.githubOrigins,
                  [key]:
                    retained &&
                    deps.now() - retained.checkedAt <= limits.retentionMs
                      ? retained.repository
                      : null,
                },
              }));
              return;
            }
            const found = result.repository ?? null;
            const repository: GitHubRepositoryName | null =
              found && isGitHubRepositoryName(found.owner, found.repository)
                ? { owner: found.owner, repository: found.repository }
                : null;
            let evicted: string | undefined;
            if (isGitHubOriginKey(key)) {
              evicted = rememberOrigin({
                key,
                repository,
                checkedAt: deps.now(),
              });
              scheduleOriginRetention();
              schedulePersist();
            }
            set((state) => {
              const githubOrigins = {
                ...state.githubOrigins,
                [key]: repository,
              };
              if (evicted !== undefined) {
                delete githubOrigins[evicted];
                originsRequested.delete(evicted);
              }
              return { githubOrigins };
            });
          });
      };

      const readDueAt = (key: string, entry: VisibleEntry): number => {
        const view = entry.view();
        const freshUntil =
          view?.status === 'ready' && !view.refreshing
            ? view.checkedAt + entry.partition.freshMs + 1
            : 0;
        return Math.max(
          freshUntil,
          entry.partition.negative.get(key)?.retryAt ?? 0,
        );
      };

      const isSettled = (key: string, entry: VisibleEntry): boolean =>
        readDueAt(key, entry) > deps.now();

      const scheduleRecheck = (key: string): void => {
        const entry = visible.get(key);
        if (!entry || modeOf(entry.partition) !== 'replace') return;
        entry.attempted = true;
        if (entry.recheck !== null) clearTimeout(entry.recheck);
        entry.recheck = null;
        const delay =
          Math.max(readDueAt(key, entry), entry.partition.pausedUntil) -
          deps.now();
        if (delay <= 0) return;
        entry.recheck = setTimeout(() => {
          entry.recheck = null;
          if (modeOf(entry.partition) !== 'replace') return;
          entry.attempted = false;
          if (admit(key)) pump();
        }, delay);
      };

      const resumeQueueAt = (at: number): void => {
        if (resumeTimer !== null && resumeAt <= at) return;
        if (resumeTimer !== null) clearTimeout(resumeTimer);
        resumeAt = at;
        resumeTimer = setTimeout(() => {
          resumeTimer = null;
          pump();
        }, at - deps.now());
      };

      const pump = (): void => {
        const now = deps.now();
        let pausedUntil = Infinity;
        let index = 0;
        while (
          passive.size < LINEAR_VISIBILITY_QUEUE_LIMITS.concurrent &&
          index < pending.length
        ) {
          const key = pending[index];
          const entry = key === undefined ? undefined : visible.get(key);
          if (key === undefined || !entry) {
            pending.splice(index, 1);
            continue;
          }
          const partition = entry.partition;
          if (modeOf(partition) !== 'replace') {
            pending.splice(index, 1);
            continue;
          }
          if (now < partition.pausedUntil) {
            pausedUntil = Math.min(pausedUntil, partition.pausedUntil);
            index += 1;
            continue;
          }
          pending.splice(index, 1);
          passive.set(key, partition);
          const queueGeneration = partition.generation;
          void entry.load().finally(() => {
            if (queueGeneration !== partition.generation) return;
            if (passive.get(key) !== partition) return;
            passive.delete(key);
            refill();
          });
        }
        if (pausedUntil !== Infinity) resumeQueueAt(pausedUntil);
      };

      const admit = (key: string): boolean => {
        const entry = visible.get(key);
        if (
          !entry ||
          modeOf(entry.partition) !== 'replace' ||
          entry.timer !== null ||
          entry.attempted
        )
          return false;
        if (
          pending.includes(key) ||
          passive.has(key) ||
          isSettled(key, entry)
        ) {
          return false;
        }
        if (
          pendingFor(entry.partition) >= LINEAR_VISIBILITY_QUEUE_LIMITS.pending
        ) {
          return false;
        }
        pending.push(key);
        return true;
      };

      const pendingFor = (partition: PartitionState): number =>
        pending.filter((key) => visible.get(key)?.partition === partition)
          .length;

      const refill = (): void => {
        for (const key of Array.from(visible.keys())) admit(key);
        pump();
      };

      const watchIn = <T, P>(
        partition: Partition<T, P>,
        target: T,
      ): (() => void) => {
        if (modeOf(partition.state) !== 'replace') return () => undefined;
        const key = partition.keyOf(target);
        let entry = visible.get(key);
        if (!entry) {
          entry = {
            partition: partition.state,
            load: (): Promise<P | null> => loadIn(partition, target, true),
            view: (): ReferencePreviewView<P> | undefined =>
              partition.viewsOf(get())[key],
            count: 0,
            timer: null,
            recheck: null,
            attempted: false,
          };
          visible.set(key, entry);
        }
        const watched = entry;
        watched.count += 1;
        if (watched.count === 1) {
          touch(key);
          watched.timer = setTimeout(() => {
            watched.timer = null;
            if (admit(key)) pump();
            else if (isSettled(key, watched)) scheduleRecheck(key);
          }, LINEAR_VISIBILITY_QUEUE_LIMITS.debounceMs);
        }
        let released = false;
        return (): void => {
          if (released || visible.get(key) !== watched) return;
          released = true;
          watched.count -= 1;
          if (watched.count > 0) return;
          clearVisibleTimers(watched);
          visible.delete(key);
          const index = pending.indexOf(key);
          if (index >= 0) pending.splice(index, 1);
        };
      };

      const loadIn = <T, P>(
        partition: Partition<T, P>,
        target: T,
        passiveRead = false,
      ): Promise<P | null> => {
        if (modeOf(partition.state) === 'off') return Promise.resolve(null);
        if (passiveRead && modeOf(partition.state) !== 'replace') {
          return Promise.resolve(null);
        }
        const key = partition.keyOf(target);
        touch(key);
        const existing = partition.inflight.get(key);
        if (existing) {
          if (!passiveRead) demanded.add(key);
          return existing;
        }
        const loadGeneration = partition.state.generation;
        const modeGeneration = partition.state.modeGeneration;
        const promise = run(partition, target, key, passiveRead).finally(() => {
          if (partition.inflight.get(key) === promise) {
            partition.inflight.delete(key);
            demanded.delete(key);
          }
          if (
            loadGeneration === partition.state.generation &&
            modeGeneration === partition.state.modeGeneration
          ) {
            scheduleRecheck(key);
          }
        });
        partition.inflight.set(key, promise);
        return promise;
      };

      const applyModeChange = (
        partition: PartitionState,
        mode: ReferenceEnrichmentMode,
      ): void => {
        if (mode !== 'replace') {
          for (const [key, entry] of Array.from(visible)) {
            if (entry.partition !== partition) continue;
            clearVisibleTimers(entry);
            visible.delete(key);
            const index = pending.indexOf(key);
            if (index >= 0) pending.splice(index, 1);
          }
          if (resumeTimer !== null) clearTimeout(resumeTimer);
          resumeTimer = null;
          resumeAt = 0;
          pump();
        }
        if (mode !== 'off') return;
        partition.modeGeneration += 1;
        partition.connectionPending = false;
        if (partition.confirmTimer !== null)
          clearTimeout(partition.confirmTimer);
        partition.confirmTimer = null;
        const issue = issueOf(partition);
        if (issue) {
          for (const key of Array.from(issue.inflight.keys()))
            demanded.delete(key);
          issue.inflight.clear();
          issue.machines.forEach((machine) => {
            machine.pending = false;
            machine.open = null;
            if (machine.timer !== null) clearTimeout(machine.timer);
            machine.timer = null;
            if (machine.deadline !== null) clearTimeout(machine.deadline);
            machine.deadline = null;
          });
        } else {
          for (const key of Array.from(github.inflight.keys()))
            demanded.delete(key);
          github.inflight.clear();
          for (const key of Array.from(originsPending.keys()))
            originsRequested.delete(key);
          originsPending.clear();
        }
      };

      const partitionStates = (): PartitionState[] => [
        ...Array.from(issuePartitions.values(), (issue) => issue.state),
        githubState,
      ];
      const appliedModes = new Map<PartitionState, ReferenceEnrichmentMode>(
        partitionStates().map((partition) => [partition, modeOf(partition)]),
      );
      const onModeChange = (): void => {
        for (const partition of partitionStates()) {
          const mode = modeOf(partition);
          if (appliedModes.get(partition) === mode) continue;
          appliedModes.set(partition, mode);
          applyModeChange(partition, mode);
        }
      };

      const saved = readSaved();
      entries = saved.entries;
      scheduleOriginRetention();
      const initialViews: Record<string, LinearPreviewView> = {};
      const initialGitHubViews: Record<string, GitHubPreviewView> = {};
      const initialIssueViews: Record<
        string,
        Record<string, IssuePreviewStoreView>
      > = {};
      const initialIssueCatalogs: Record<string, IssueKeyCatalogState> = {};
      let initialCatalog = IDLE_CATALOG;
      issuePartitions.forEach((issue) => {
        const id = issue.source.id;
        const savedScope =
          issue === linear ? saved.scope : (saved.issueScopes.get(id) ?? null);
        if (savedScope === null) return;
        issue.state.scope = savedScope;
        issue.state.presumed = true;
        const views: Record<string, IssuePreviewStoreView> =
          issue === linear ? initialViews : {};
        saved.entries.forEach((entry, key) => {
          if (
            !isGitHubEntry(entry) &&
            entry.provider === id &&
            entry.scope === savedScope
          ) {
            views[key] = readyView(entry.preview, entry.checkedAt, false);
          }
        });
        if (issue !== linear) initialIssueViews[id] = views;
        issue.machines.forEach((machine) => {
          const restored = restoredCatalog(issue, machine);
          if (issue === linear) initialCatalog = restored;
          else initialIssueCatalogs[machine.key] = restored;
        });
      });
      if (saved.githubScope !== null) {
        const savedScope = saved.githubScope;
        githubState.scope = savedScope;
        githubState.presumed = true;
        saved.entries.forEach((entry, key) => {
          if (isGitHubEntry(entry) && entry.scope === savedScope) {
            initialGitHubViews[key] = readyView(
              entry.preview,
              entry.checkedAt,
              false,
            );
          }
        });
      }

      liveStoreResets.add(reset);
      liveModeChanges.add(onModeChange);
      if (typeof window !== 'undefined') {
        window.addEventListener('storage', onStorage);
      }
      dispose = (): void => {
        liveStoreResets.delete(reset);
        liveModeChanges.delete(onModeChange);
        if (typeof window !== 'undefined') {
          window.removeEventListener('storage', onStorage);
        }
        if (writeTimer !== null) clearTimeout(writeTimer);
        if (touchTimer !== null) clearTimeout(touchTimer);
        if (resumeTimer !== null) clearTimeout(resumeTimer);
        if (originRetentionTimer !== null) clearTimeout(originRetentionTimer);
        issuePartitions.forEach((issue) =>
          issue.machines.forEach(clearMachineTimers),
        );
        for (const partition of partitionStates()) {
          if (partition.confirmTimer !== null) {
            clearTimeout(partition.confirmTimer);
          }
        }
        visible.forEach(clearVisibleTimers);
        visible.clear();
        pending.length = 0;
        for (const partition of partitionStates()) partition.generation += 1;
        githubState.modeGeneration += 1;
      };

      const issueFor = (providerId: string): IssuePartition | undefined =>
        issuePartitions.get(providerId);

      return {
        views: initialViews,
        teamCatalog: initialCatalog,
        epoch: 0,
        load: (request) => loadIn(linear, issueRequestOf(request)),
        ensureTeamCatalog: () => ensureCatalog(linear, linearMachine),
        watch: (request) => watchIn(linear, issueRequestOf(request)),
        githubViews: initialGitHubViews,
        githubConnected: saved.githubScope !== null,
        githubEpoch: 0,
        ensureGitHubConnection,
        loadGitHub: (target) => loadIn(github, target),
        watchGitHub: (target) => watchIn(github, target),
        githubOrigins: Object.fromEntries(
          saved.origins.map((entry) => [entry.key, entry.repository]),
        ),
        ensureGitHubOrigin,
        issueViews: initialIssueViews,
        issueCatalogs: initialIssueCatalogs,
        issueEpochs: {},
        loadIssue: (providerId, request) => {
          const issue = issueFor(providerId);
          return issue ? loadIn(issue, request) : Promise.resolve(null);
        },
        watchIssue: (providerId, request) => {
          const issue = issueFor(providerId);
          return issue ? watchIn(issue, request) : () => undefined;
        },
        ensureIssueCatalog: (providerId, projectId) => {
          const issue = issueFor(providerId);
          if (!issue) return () => undefined;
          const machine = machineFor(issue, projectId);
          machine.viewers += 1;
          ensureCatalog(issue, machine);
          let released = false;
          return (): void => {
            if (released) return;
            released = true;
            machine.viewers -= 1;
          };
        },
      };
    });
  store[CLIENT_STORE_DISPOSE] = (): void => dispose();
  return store;
}

export function issuePreviewViewOf(
  state: LinearPreviewStoreState,
  providerId: string,
  request: IssueReferenceRequest,
): IssuePreviewStoreView | undefined {
  const key = issuePreviewKey(providerId, request);
  return providerId === LINEAR
    ? state.views[key]
    : state.issueViews[providerId]?.[key];
}

export function issueKeyCatalogOf(
  state: LinearPreviewStoreState,
  providerId: string,
  catalogKey: string,
): IssueKeyCatalogState | undefined {
  return providerId === LINEAR
    ? state.teamCatalog
    : state.issueCatalogs[catalogKey];
}

export function issueEpochOf(
  state: LinearPreviewStoreState,
  providerId: string,
): number {
  return providerId === LINEAR
    ? state.epoch
    : (state.issueEpochs[providerId] ?? 0);
}

export const useLinearPreviewStore = createClientStore((client) =>
  createLinearPreviewStore(client, DEFAULT_DEPS, {
    issueSources: [jiraPreviewSource(client)],
  }),
);
