import {
  GITHUB_TITLE_MAX_CODE_POINTS,
  gitHubPreviewTargetKey,
  isGitHubAvatarUrl,
  isGitHubRepositoryName,
  parseGitHubPullPreviewFacts,
  type GitHubItemPreview,
  type GitHubItemState,
  type GitHubOriginRepository,
  type GitHubPreviewResult,
  type GitHubPreviewScope,
  type GitHubPreviewTarget,
  type GitHubReferenceOrigin,
  type GitHubRepositoryPreview,
} from '@canopy/protocol/reference-previews';
import { validateId } from '../identifiers';
import {
  githubErrorHeaders,
  githubErrorStatus,
  isGitHubBrokerError,
} from './broker/errors';
import {
  normalizeGitHubHeaders,
  retryAfterMs as parseRetryAfterMs,
} from './broker/rate-limit';

const REVOKED_WINDOW_MS = 5 * 60 * 1000;
const MAX_DESCRIPTION_SOURCE = 4_000;
const MAX_DESCRIPTION_EXCERPT = 280;
const MAX_FIELD = 200;
const MAX_URL_LENGTH = 2_048;
const MAX_TIMESTAMP_LENGTH = 64;

export interface GitHubItemRequest {
  readonly owner: string;
  readonly repository: string;
  readonly number: number;
}

export interface GitHubRepositoryRequest {
  readonly owner: string;
  readonly repository: string;
}

export interface GitHubPullState {
  readonly merged: boolean;
  readonly draft: boolean;
}

export interface GitHubReferencePreviewDeps {
  resolveScope: () => Promise<string | null>;
  generation: () => string;
  requestItem: (item: GitHubItemRequest) => Promise<unknown>;
  readPullState: (item: GitHubItemRequest) => Promise<GitHubPullState | null>;
  requestRepository: (repository: GitHubRepositoryRequest) => Promise<unknown>;
  resolveOriginRepository: (origin: {
    projectId: string;
    worktreeId: string;
  }) => Promise<string | null>;
  isCoworkProject: (projectId: string) => boolean | Promise<boolean>;
  readTrackedPull?: (
    target: GitHubItemRequest,
    scope: string,
  ) => Promise<TrackedPullFacts | null>;
  readPullFacts?: (
    item: GitHubItemRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  now: () => number;
}

export interface TrackedPullFacts {
  readonly scope: string;
  readonly capturedAt: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly state: 'open' | 'closed' | 'merged' | 'draft';
  readonly author: string | null;
  readonly updatedAt: string;
}

export const PULL_FACTS_TIMEOUT_MS = 1_500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max = MAX_FIELD): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const codePoints = Array.from(text);
  return codePoints.length > max
    ? `${codePoints
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
    : text;
}

function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  return boundedText(
    value
      .slice(0, MAX_DESCRIPTION_SOURCE)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[`*_~#>|]/g, ''),
    max,
  );
}

function descriptionExcerpt(value: unknown): string | null {
  return plainText(value, MAX_DESCRIPTION_EXCERPT);
}

function trackedPullPreview(
  facts: TrackedPullFacts,
  target: GitHubItemRequest,
): GitHubItemPreview | null {
  if (
    typeof facts.title !== 'string' ||
    typeof facts.body !== 'string' ||
    (facts.author !== null && typeof facts.author !== 'string')
  )
    return null;
  const url = gitHubUrl(facts.url);
  if (!url) return null;
  const parsed = new URL(url);
  if (
    parsed.pathname.toLowerCase() !==
      `/${target.owner}/${target.repository}/pull/${target.number}` ||
    parsed.search ||
    parsed.hash
  )
    return null;
  const title = boundedText(facts.title, GITHUB_TITLE_MAX_CODE_POINTS);
  const updatedAt = timestamp(facts.updatedAt);
  if (
    !title ||
    !updatedAt ||
    (facts.state !== 'open' &&
      facts.state !== 'closed' &&
      facts.state !== 'merged' &&
      facts.state !== 'draft')
  )
    return null;
  return {
    kind: 'item',
    owner: target.owner,
    repository: target.repository,
    number: target.number,
    itemType: 'pull',
    title,
    url,
    description: descriptionExcerpt(facts.body),
    state:
      facts.state === 'merged'
        ? 'merged'
        : facts.state === 'draft'
          ? 'open'
          : facts.state,
    draft: facts.state === 'draft',
    author: boundedText(facts.author),
    updatedAt,
  };
}

function gitHubUrl(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > MAX_URL_LENGTH ||
    !value.startsWith('https://github.com/')
  ) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      url.port === '' &&
      url.username === '' &&
      url.password === ''
      ? value
      : null;
  } catch {
    return null;
  }
}

function timestamp(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TIMESTAMP_LENGTH &&
    Number.isFinite(Date.parse(value))
    ? value
    : null;
}

function pullStateOf(
  draft: unknown,
  mergedAt: unknown,
): GitHubPullState | null {
  if (typeof draft !== 'boolean') return null;
  if (mergedAt !== null && typeof mergedAt !== 'string') return null;
  return { merged: mergedAt !== null, draft };
}

function toItemPreview(
  data: Record<string, unknown>,
  item: GitHubItemRequest,
  pull: GitHubPullState | null,
): GitHubItemPreview | null {
  const title = boundedText(data.title, GITHUB_TITLE_MAX_CODE_POINTS);
  const url = gitHubUrl(data.html_url);
  const updatedAt = timestamp(data.updated_at);
  const rawState = data.state;
  if (
    !title ||
    !url ||
    !updatedAt ||
    (rawState !== 'open' && rawState !== 'closed')
  ) {
    return null;
  }
  const state: GitHubItemState = pull?.merged ? 'merged' : rawState;
  return {
    kind: 'item',
    owner: item.owner,
    repository: item.repository,
    number: item.number,
    itemType: pull ? 'pull' : 'issue',
    title,
    url,
    description: descriptionExcerpt(data.body),
    state,
    draft: pull?.draft ?? false,
    author: isRecord(data.user) ? boundedText(data.user.login) : null,
    authorAvatarUrl:
      isRecord(data.user) && isGitHubAvatarUrl(data.user.avatar_url)
        ? data.user.avatar_url
        : null,
    updatedAt,
  };
}

function toRepositoryPreview(
  data: unknown,
  repository: GitHubRepositoryRequest,
): GitHubRepositoryPreview | null {
  if (!isRecord(data)) return null;
  const fullName = boundedText(data.full_name);
  const url = gitHubUrl(data.html_url);
  const updatedAt = timestamp(data.updated_at);
  if (
    !fullName ||
    !url ||
    !updatedAt ||
    typeof data.private !== 'boolean' ||
    typeof data.archived !== 'boolean'
  ) {
    return null;
  }
  return {
    kind: 'repository',
    owner: repository.owner,
    repository: repository.repository,
    fullName,
    url,
    description: boundedText(data.description, MAX_DESCRIPTION_EXCERPT),
    private: data.private,
    archived: data.archived,
    updatedAt,
  };
}

function rateLimitRetryAfterMs(error: unknown, now: number): number | null {
  const cause: unknown = isGitHubBrokerError(error) ? error.cause : error;
  const headers = normalizeGitHubHeaders(githubErrorHeaders(cause));
  const retryAfter = parseRetryAfterMs(headers['retry-after'], now);
  if (retryAfter !== undefined) return retryAfter;
  const reset = Number(headers['x-ratelimit-reset']);
  if (
    headers['x-ratelimit-remaining'] === '0' &&
    headers['x-ratelimit-reset'] !== undefined &&
    Number.isFinite(reset)
  ) {
    return Math.max(0, reset * 1_000 - now);
  }
  return isGitHubBrokerError(error) && error.retryAt !== undefined
    ? Math.max(0, error.retryAt - now)
    : null;
}

type FailureResult = Exclude<GitHubPreviewResult, { status: 'ok' }>;

function failureResult(
  error: unknown,
  scope: string,
  now: number,
): FailureResult {
  if (!isGitHubBrokerError(error)) {
    const status = githubErrorStatus(error);
    return status === 410 || status === 451
      ? { status: 'unavailable', scope }
      : { status: 'failed' };
  }
  switch (error.code) {
    case 'not_authenticated':
      return { status: 'disconnected' };
    case 'not_found':
    case 'permission_denied':
      return { status: 'unavailable', scope };
    case 'rate_limited':
      return {
        status: 'rate-limited',
        retryAfterMs: rateLimitRetryAfterMs(error, now),
      };
    default:
      return { status: 'failed' };
  }
}

export function createGitHubReferencePreviewReader(
  deps: GitHubReferencePreviewDeps,
): {
  readScope: () => Promise<GitHubPreviewScope>;
  readOrigin: (
    origin: GitHubReferenceOrigin,
  ) => Promise<GitHubOriginRepository>;
  read: (target: GitHubPreviewTarget) => Promise<GitHubPreviewResult>;
} {
  const revokedUntil = new Map<string, number>();

  const currentCredential = async (): Promise<{
    scope: string;
    revokedForMs: number;
  } | null> => {
    const scope = await deps.resolveScope();
    if (scope === null) return null;
    const until = revokedUntil.get(scope);
    if (until !== undefined && deps.now() >= until) revokedUntil.delete(scope);
    const revokedForMs =
      until !== undefined && deps.now() < until ? until - deps.now() : 0;
    return { scope, revokedForMs };
  };

  const resolveScope = async (): Promise<{ scope: string } | null> => {
    const current = await currentCredential();
    return current && current.revokedForMs === 0
      ? { scope: current.scope }
      : null;
  };

  const withPullFacts = async (
    preview: GitHubItemPreview,
  ): Promise<GitHubItemPreview> => {
    const readPullFacts = deps.readPullFacts;
    if (preview.itemType !== 'pull' || !readPullFacts) return preview;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, PULL_FACTS_TIMEOUT_MS);
    });
    const read = readPullFacts(
      {
        owner: preview.owner,
        repository: preview.repository,
        number: preview.number,
      },
      { signal: controller.signal },
    ).catch(() => null);
    try {
      const facts = parseGitHubPullPreviewFacts(
        await Promise.race([read, timedOut]),
      );
      return facts ? { ...preview, pull: facts } : preview;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };

  const fetchPreview = async (
    target: GitHubPreviewTarget,
  ): Promise<GitHubItemPreview | GitHubRepositoryPreview | null> => {
    if (target.kind === 'repository') {
      return toRepositoryPreview(
        await deps.requestRepository({
          owner: target.owner,
          repository: target.repository,
        }),
        target,
      );
    }
    const item: GitHubItemRequest = {
      owner: target.owner,
      repository: target.repository,
      number: target.number,
    };
    const data = await deps.requestItem(item);
    if (!isRecord(data)) return null;
    if (!isRecord(data.pull_request)) return toItemPreview(data, item, null);
    const pull =
      pullStateOf(data.draft, data.pull_request.merged_at) ??
      (await deps.readPullState(item));
    return pull ? toItemPreview(data, item, pull) : null;
  };

  const reads = new Map<string, Promise<GitHubPreviewResult>>();

  return {
    readScope: async (): Promise<GitHubPreviewScope> => {
      const current = await currentCredential();
      if (!current) return { scope: null };
      return current.revokedForMs > 0
        ? { scope: null, retryAfterMs: current.revokedForMs }
        : { scope: current.scope };
    },
    readOrigin: async (origin): Promise<GitHubOriginRepository> => {
      if (origin.kind !== 'worktree') return { repository: null };
      try {
        validateId(origin.projectId, 'projectId');
        validateId(origin.worktreeId, 'worktreeId');
      } catch {
        return { repository: null };
      }
      if (await deps.isCoworkProject(origin.projectId))
        return { repository: null };
      const found = await deps.resolveOriginRepository({
        projectId: origin.projectId,
        worktreeId: origin.worktreeId,
      });
      if (found === null) return { repository: null };
      const parts = found.split('/');
      if (parts.length !== 2) return { repository: null };
      const [owner, repository] = parts;
      return isGitHubRepositoryName(owner, repository)
        ? { repository: { owner, repository } }
        : { repository: null };
    },
    read: async (target): Promise<GitHubPreviewResult> => {
      let identity: Awaited<ReturnType<typeof resolveScope>>;
      try {
        identity = await resolveScope();
      } catch {
        return { status: 'failed' };
      }
      if (!identity) return { status: 'disconnected' };
      const generation = deps.generation();
      const key = `${generation}\0${identity.scope}\0${gitHubPreviewTargetKey(target)}`;
      const existing = reads.get(key);
      if (existing) return existing;
      const read = (async (): Promise<GitHubPreviewResult> => {
        try {
          if (target.kind === 'item' && deps.readTrackedPull) {
            const facts = await deps
              .readTrackedPull(target, identity.scope)
              .catch(() => null);
            const capturedAt = facts?.capturedAt ?? NaN;
            if (
              facts?.scope === identity.scope &&
              Number.isFinite(capturedAt) &&
              capturedAt <= deps.now() &&
              deps.now() - capturedAt <= 5 * 60 * 1000
            ) {
              const preview = trackedPullPreview(facts, target);
              if (preview) {
                return {
                  status: 'ok',
                  scope: identity.scope,
                  preview: await withPullFacts(preview),
                  fetchedAt: capturedAt,
                };
              }
            }
          }
          const fetched = await fetchPreview(target);
          const preview =
            fetched?.kind === 'item' ? await withPullFacts(fetched) : fetched;
          return preview
            ? { status: 'ok', scope: identity.scope, preview }
            : { status: 'unavailable', scope: identity.scope };
        } catch (error: unknown) {
          const result = failureResult(error, identity.scope, deps.now());
          if (result.status === 'disconnected') {
            revokedUntil.set(identity.scope, deps.now() + REVOKED_WINDOW_MS);
          }
          return result;
        }
      })()
        .then(async (result): Promise<GitHubPreviewResult> => {
          if (generation !== deps.generation())
            return { status: 'disconnected' };
          let current: Awaited<ReturnType<typeof resolveScope>>;
          try {
            current = await resolveScope();
          } catch {
            return { status: 'failed' };
          }
          if (
            current?.scope !== identity.scope ||
            generation !== deps.generation()
          )
            return { status: 'disconnected' };
          return result;
        })
        .finally(() => reads.delete(key));
      reads.set(key, read);
      return read;
    },
  };
}
