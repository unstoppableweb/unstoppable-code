import { parseHomePullRequestReference } from '@canopy/protocol/portable-tasks/pull-request-reference';
import {
  findIssueLink,
  mapIssueKeys,
  type IssueReferenceShape,
} from '@canopy/protocol/reference-previews';

export type CreateFromMode = 'new' | 'branch' | 'pr' | 'issue';

export type CreateFromSource = Exclude<CreateFromMode, 'new'>;

export interface DetectedReference {
  mode: CreateFromSource;
  value: string;
}

const LINEAR_IDENTIFIER_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const LINEAR_PROVIDER_ID = 'linear';
const NO_OTHER_TRACKERS: readonly IssueReferenceShape[] = [];

export interface ParsedGitHubRepositoryReference {
  owner: string;
  repo: string;
  repositoryKey: string;
  url: string;
}

export type CreateFromLinkReference =
  | (ParsedGitHubRepositoryReference & {
      kind: 'repository';
      key: string;
    })
  | (ParsedGitHubRepositoryReference & {
      kind: 'pr';
      number: number;
      key: string;
    })
  | {
      kind: 'issue';
      providerId: string | null;
      identifier: string;
      key: string;
      site?: string;
    };

export interface ExtractedCreateFromReferences {
  references: CreateFromLinkReference[];
  complete: boolean;
}

const MAX_REFERENCE_TEXT_LENGTH = 100_000;
const MAX_REFERENCE_URL_LENGTH = 2_048;
const MAX_REFERENCE_COUNT = 100;
const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
const TRAILING_URL_PUNCTUATION_RE = /[)\]},.;:!]+$/;

function legacyReferenceUrls(input: string): string[] {
  const urls = Array.from(input.matchAll(URL_IN_TEXT_RE), (match) => match[0]);
  if (/^(?:github\.com|linear\.app)\//i.test(input)) {
    urls.unshift(`https://${input}`);
  }
  return urls;
}

function parseReferenceUrl(input: string): URL | null {
  const trimmed = input
    .trim()
    .replace(TRAILING_URL_PUNCTUATION_RE, '')
    .split(/[?#]/, 1)[0];
  if (trimmed.length > MAX_REFERENCE_URL_LENGTH) return null;
  try {
    const url = new URL(trimmed);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      url.port
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function githubRepositoryFromUrl(
  url: URL,
): ParsedGitHubRepositoryReference | null {
  if (url.hostname !== 'github.com') return null;
  const parts = url.pathname.split('/');
  const owner = parts[1]?.toLowerCase();
  const repo = parts[2]?.replace(/\.git$/i, '').toLowerCase();
  if (
    !owner ||
    !repo ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(owner) ||
    !/^[a-z0-9_.-]+$/.test(repo) ||
    repo === '.' ||
    repo === '..'
  ) {
    return null;
  }
  return {
    owner,
    repo,
    repositoryKey: `github.com/${owner}/${repo}`,
    url: `https://github.com/${owner}/${repo}`,
  };
}

export function parseGitHubRepositoryReference(
  input: string,
): ParsedGitHubRepositoryReference | null {
  const url = parseReferenceUrl(input);
  if (
    !url ||
    !/^\/[^/]+\/[^/]+(?:\/|\/tree\/[^/]+(?:\/.*)?)?$/.test(url.pathname)
  ) {
    return null;
  }
  return githubRepositoryFromUrl(url);
}

function parseLinkReference(input: string): CreateFromLinkReference | null {
  const url = parseReferenceUrl(input);
  if (!url) return null;
  if (url.hostname === 'linear.app') {
    const match = url.pathname.match(
      /^\/([^/]+)\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/[^/]+)?\/?$/,
    );
    if (!match) return null;
    const identifier = match[2].toUpperCase();
    return {
      kind: 'issue',
      providerId: LINEAR_PROVIDER_ID,
      identifier,
      key: `linear:${identifier}`,
      site: match[1].toLowerCase(),
    };
  }
  const repository = githubRepositoryFromUrl(url);
  if (!repository) return null;
  const pullRequest = parseHomePullRequestReference(input);
  if (
    pullRequest &&
    pullRequest.owner === repository.owner &&
    pullRequest.repo === repository.repo
  ) {
    return {
      ...repository,
      kind: 'pr',
      number: pullRequest.number,
      url: `${repository.url}/pull/${pullRequest.number}`,
      key: `${repository.repositoryKey}/pull/${pullRequest.number}`,
    };
  }
  if (!parseGitHubRepositoryReference(input)) return null;
  return { ...repository, kind: 'repository', key: repository.repositoryKey };
}

export type ScannedIssueReference =
  | { kind: 'issue-key'; identifier: string; key: string }
  | {
      kind: 'issue-link';
      providerId: string;
      identifier: string;
      site: string;
      key: string;
    };

export interface ReferenceOccurrence {
  start: number;
  end: number;
  reference: CreateFromLinkReference | ScannedIssueReference;
  originalUrl?: string;
}

export interface ScannedReferenceOccurrences {
  occurrences: ReferenceOccurrence[];
  complete: boolean;
}

const STANDALONE_IDENTIFIER_RE =
  /(?:^|[^A-Za-z0-9_./@-])([A-Za-z][A-Za-z0-9]*-\d+)(?![A-Za-z0-9_/@-]|\.[A-Za-z0-9_])/g;

function issueLinkOccurrence(
  url: string,
  shapes: readonly IssueReferenceShape[],
): ScannedIssueReference | null {
  const link = findIssueLink(url, shapes);
  return link
    ? {
        kind: 'issue-link',
        providerId: link.providerId,
        identifier: link.identifier,
        site: link.site,
        key: `${link.providerId}:${link.identifier}`,
      }
    : null;
}

function legacyLinkOf(value: string): CreateFromLinkReference | null {
  const legacy = parseLinkReference(value);
  return legacy && legacy.kind !== 'issue' ? legacy : null;
}

function collectIssueOccurrences(
  text: string,
  shapes: readonly IssueReferenceShape[],
): ReferenceOccurrence[] {
  const occurrences: ReferenceOccurrence[] = [];
  const withoutUrls = text.replace(
    URL_IN_TEXT_RE,
    (value: string, start: number): string => {
      const originalUrl = value.replace(TRAILING_URL_PUNCTUATION_RE, '');
      const reference =
        issueLinkOccurrence(originalUrl, shapes) ?? legacyLinkOf(value);
      if (reference) {
        occurrences.push({
          start,
          end: start + originalUrl.length,
          reference,
          originalUrl,
        });
      }
      return ' '.repeat(value.length);
    },
  );
  occurrences.push(
    ...mapIssueKeys(
      withoutUrls,
      shapes,
      (start, end, identifier): ReferenceOccurrence => ({
        start,
        end,
        reference: { kind: 'issue-key', identifier, key: `key:${identifier}` },
      }),
    ),
  );
  return occurrences;
}

function otherTrackerLinkOf(
  value: string,
  otherTrackers: readonly IssueReferenceShape[],
): CreateFromLinkReference | null {
  const link = findIssueLink(
    value.replace(TRAILING_URL_PUNCTUATION_RE, ''),
    otherTrackers,
  );
  return (
    link && {
      kind: 'issue',
      providerId: link.providerId,
      identifier: link.identifier,
      key: `${link.providerId}:${link.identifier}`,
      site: link.site,
    }
  );
}

function standaloneIdentifiers(
  text: string,
  otherTrackers: readonly IssueReferenceShape[],
): string[] {
  const linear = Array.from(text.matchAll(STANDALONE_IDENTIFIER_RE), (match) =>
    match[1].toUpperCase(),
  );
  const others = mapIssueKeys(
    text,
    otherTrackers,
    (_start, _end, identifier) => identifier,
  ).filter((identifier) =>
    otherTrackers.some((tracker) => tracker.isIssueIdentifier(identifier)),
  );
  return [...new Set([...linear, ...others])];
}

function collectCreateFromReferences(
  text: string,
  otherTrackers: readonly IssueReferenceShape[],
): CreateFromLinkReference[] {
  const references: CreateFromLinkReference[] = [];
  const withoutUrls = text.replace(URL_IN_TEXT_RE, (value: string): string => {
    const reference =
      parseLinkReference(value) ?? otherTrackerLinkOf(value, otherTrackers);
    if (reference) references.push(reference);
    return ' '.repeat(value.length);
  });
  for (const identifier of standaloneIdentifiers(withoutUrls, otherTrackers)) {
    references.push({
      kind: 'issue',
      providerId: null,
      identifier,
      key: `linear:${identifier}`,
    });
  }
  return references;
}

type LinkedIssue = Extract<CreateFromLinkReference, { kind: 'issue' }>;

function separateIssueSites(
  references: readonly CreateFromLinkReference[],
): CreateFromLinkReference[] {
  const linked = new Map<string, Map<string, LinkedIssue>>();
  for (const reference of references) {
    if (reference.kind !== 'issue' || reference.site === undefined) continue;
    const places =
      linked.get(reference.identifier) ?? new Map<string, LinkedIssue>();
    places.set(`${reference.key}@${reference.site}`, reference);
    linked.set(reference.identifier, places);
  }
  return references.flatMap((reference): CreateFromLinkReference[] => {
    if (reference.kind !== 'issue') return [reference];
    const places = linked.get(reference.identifier);
    if (places === undefined) return [reference];
    if (places.size === 1) return [...places.values()];
    return reference.site === undefined
      ? []
      : [{ ...reference, key: `${reference.key}@${reference.site}` }];
  });
}

export function scanReferenceOccurrences(
  text: string,
  issueShapes: readonly IssueReferenceShape[],
): ScannedReferenceOccurrences {
  if (text.length > MAX_REFERENCE_TEXT_LENGTH) {
    return { occurrences: [], complete: false };
  }
  const occurrences = collectIssueOccurrences(text, issueShapes).sort(
    (left, right) => left.start - right.start,
  );
  return {
    occurrences: occurrences.slice(0, MAX_REFERENCE_COUNT),
    complete: occurrences.length <= MAX_REFERENCE_COUNT,
  };
}

export function extractCreateFromReferences(
  text: string,
  otherTrackers: readonly IssueReferenceShape[] = NO_OTHER_TRACKERS,
): ExtractedCreateFromReferences {
  if (text.length > MAX_REFERENCE_TEXT_LENGTH) {
    return { references: [], complete: false };
  }
  const references = new Map<string, CreateFromLinkReference>();
  for (const reference of separateIssueSites(
    collectCreateFromReferences(text, otherTrackers),
  )) {
    references.set(reference.key, reference);
  }
  const prRepositories = new Set(
    Array.from(references.values())
      .filter((reference) => reference.kind === 'pr')
      .map((reference) => reference.repositoryKey),
  );
  const candidates = Array.from(references.values()).filter(
    (reference) =>
      reference.kind !== 'repository' ||
      !prRepositories.has(reference.repositoryKey),
  );
  return {
    references: candidates.slice(0, MAX_REFERENCE_COUNT),
    complete: candidates.length <= MAX_REFERENCE_COUNT,
  };
}

export function parseLinearIdentifier(input: string): string | null {
  const trimmed = input.trim();
  if (LINEAR_IDENTIFIER_RE.test(trimmed)) {
    return trimmed;
  }

  for (const url of legacyReferenceUrls(trimmed)) {
    const reference = parseLinkReference(url);
    if (reference?.kind === 'issue') return reference.identifier;
  }

  return null;
}

export function detectCreateFromReference(
  input: string,
  otherTrackers: readonly IssueReferenceShape[] = NO_OTHER_TRACKERS,
): DetectedReference | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const linearIdentifier = parseLinearIdentifier(trimmed);
  if (linearIdentifier) {
    return { mode: 'issue', value: linearIdentifier };
  }

  if (
    findIssueLink(trimmed, otherTrackers) ||
    otherTrackers.some((tracker) => tracker.isIssueIdentifier(trimmed))
  ) {
    return { mode: 'issue', value: trimmed };
  }

  if (parseHomePullRequestReference(trimmed)) {
    return { mode: 'pr', value: trimmed };
  }

  return { mode: 'branch', value: trimmed };
}
