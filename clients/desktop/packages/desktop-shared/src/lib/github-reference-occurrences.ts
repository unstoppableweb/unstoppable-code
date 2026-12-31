import {
  isGitHubItemNumber,
  isGitHubRepositoryName,
  type GitHubPreviewTarget,
} from '@canopy/protocol/reference-previews';

type GitHubItemTarget = Extract<GitHubPreviewTarget, { kind: 'item' }>;

export type GitHubReferenceOccurrence =
  | {
      start: number;
      end: number;
      form: 'url';
      target: GitHubPreviewTarget;
      originalUrl: string;
    }
  | { start: number; end: number; form: 'qualified'; target: GitHubItemTarget }
  | { start: number; end: number; form: 'bare'; number: number };

export interface ScannedGitHubReferences {
  occurrences: GitHubReferenceOccurrence[];
  complete: boolean;
}

const MAX_TEXT_LENGTH = 100_000;
const MAX_URL_LENGTH = 2_048;
const MAX_OCCURRENCES = 100;

const SCHEME_CHAR_RE = /[A-Za-z0-9+.-]/;
const LETTER_RE = /[A-Za-z]/;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const URL_BODY_STOP_RE = /[\s<>"'`]/;
const TRAILING_URL_PUNCTUATION_RE = /[)\]},.;:!]+$/;

const GITHUB_URL_RE = /^https?:\/\/github\.com(\/[^?#]*)(?:\?[^#]*)?(?:#.*)?$/i;
const PULL_PATH_RE =
  /^\/([^/]+)\/([^/]+)\/pull\/([^/]+)(?:\/(?:files|commits|checks))?\/?$/;
const ISSUE_PATH_RE = /^\/([^/]+)\/([^/]+)\/issues\/([^/]+)\/?$/;
const REPOSITORY_PATH_RE = /^\/([^/]+)\/([^/]+)\/?$/;
const ITEM_NUMBER_RE = /^[1-9]\d{0,9}$/;

const QUALIFIED_RE =
  /(?<![A-Za-z0-9_./@#-])([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})#([1-9]\d{0,9})(?![A-Za-z0-9_#/@-]|\.\d)/g;
const BARE_RE = /(?<![A-Za-z0-9_&/#.-])#([1-9]\d{0,9})(?![A-Za-z0-9_-]|\.\d)/g;
const BARE_CUE_RE =
  /(?:(?:^|[^A-Za-z0-9_])(?:PRs?|pull requests?|pulls?|issues?|fix(?:es|ed)?|close[sd]?|resolve[sd]?|merged?|reverts?|reverted|refs?)\s*|\(\s*)$/i;
const BARE_CUE_LOOKBEHIND = 20;
const MARKDOWN_DELIMITER_RE = /[*_`~]/g;
const BARE_LIST_SEPARATOR_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+|&\s*)$/i;

const RESERVED_OWNERS: ReadonlySet<string> = new Set([
  'about',
  'account',
  'apps',
  'blog',
  'codespaces',
  'collections',
  'contact',
  'copilot',
  'customer-stories',
  'dashboard',
  'education',
  'enterprise',
  'explore',
  'features',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'organizations',
  'orgs',
  'pricing',
  'pulls',
  'readme',
  'resources',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'solutions',
  'sponsors',
  'team',
  'topics',
  'trending',
  'users',
]);

interface Span {
  start: number;
  end: number;
}

function repositoryTarget(
  rawOwner: string,
  rawRepository: string,
): GitHubPreviewTarget | null {
  const owner = rawOwner.toLowerCase();
  const repository = rawRepository.toLowerCase();
  if (
    RESERVED_OWNERS.has(owner) ||
    !isGitHubRepositoryName(owner, repository)
  ) {
    return null;
  }
  return { kind: 'repository', owner, repository };
}

function itemTarget(
  rawOwner: string,
  rawRepository: string,
  rawNumber: string,
): GitHubItemTarget | null {
  const repository = repositoryTarget(rawOwner, rawRepository);
  if (!repository || !ITEM_NUMBER_RE.test(rawNumber)) return null;
  const number = Number(rawNumber);
  if (!isGitHubItemNumber(number)) return null;
  return {
    kind: 'item',
    owner: repository.owner,
    repository: repository.repository,
    number,
  };
}

function targetFromUrl(url: string): GitHubPreviewTarget | null {
  if (url.length > MAX_URL_LENGTH) return null;
  const path = GITHUB_URL_RE.exec(url)?.[1];
  if (path === undefined) return null;
  const item = PULL_PATH_RE.exec(path) ?? ISSUE_PATH_RE.exec(path);
  if (item) return itemTarget(item[1], item[2], item[3]);
  const repository = REPOSITORY_PATH_RE.exec(path);
  return repository
    ? repositoryTarget(repository[1], repository[2].replace(/\.git$/i, ''))
    : null;
}

function findUrlSpans(text: string): Span[] {
  const spans: Span[] = [];
  let floor = 0;
  let separator = text.indexOf('://');
  while (separator >= 0) {
    let runStart = separator;
    while (runStart > floor && SCHEME_CHAR_RE.test(text[runStart - 1])) {
      runStart -= 1;
    }
    let start = -1;
    for (let index = runStart; index < separator; index += 1) {
      if (
        LETTER_RE.test(text[index]) &&
        (index === 0 || !WORD_CHAR_RE.test(text[index - 1]))
      ) {
        start = index;
        break;
      }
    }
    let end = separator + 3;
    while (
      start >= 0 &&
      end < text.length &&
      !URL_BODY_STOP_RE.test(text[end])
    ) {
      end += 1;
    }
    if (end > separator + 3) {
      spans.push({ start, end });
      floor = end;
      separator = text.indexOf('://', end);
    } else {
      floor = separator + 1;
      separator = text.indexOf('://', separator + 1);
    }
  }
  return spans;
}

function mask(text: string, spans: readonly Span[]): string {
  let masked = '';
  let cursor = 0;
  for (const { start, end } of spans) {
    masked += text.slice(cursor, start) + ' '.repeat(end - start);
    cursor = end;
  }
  return masked + text.slice(cursor);
}

function collectOccurrences(
  text: string,
  bareNumbers: ReadonlySet<number> | undefined,
): GitHubReferenceOccurrence[] {
  const occurrences: GitHubReferenceOccurrence[] = [];
  const urlSpans = findUrlSpans(text);
  for (const { start, end } of urlSpans) {
    const originalUrl = text
      .slice(start, end)
      .replace(TRAILING_URL_PUNCTUATION_RE, '');
    const target = targetFromUrl(originalUrl);
    if (target) {
      occurrences.push({
        start,
        end: start + originalUrl.length,
        form: 'url',
        target,
        originalUrl,
      });
    }
  }

  const withoutUrls = mask(text, urlSpans);
  const qualifiedSpans: Span[] = [];
  for (const match of Array.from(withoutUrls.matchAll(QUALIFIED_RE))) {
    const target = itemTarget(match[1], match[2], match[3]);
    if (!target) continue;
    const span = { start: match.index, end: match.index + match[0].length };
    qualifiedSpans.push(span);
    occurrences.push({ ...span, form: 'qualified', target });
  }

  const withoutReferences = mask(withoutUrls, qualifiedSpans);
  const ends = occurrences.map((occurrence) => occurrence.end);
  ends.sort((left, right) => left - right);
  let endIndex = 0;
  let previousEnd = -1;
  for (const match of Array.from(withoutReferences.matchAll(BARE_RE))) {
    const number = Number(match[1]);
    if (!isGitHubItemNumber(number)) continue;
    while (endIndex < ends.length && ends[endIndex] <= match.index) {
      previousEnd = Math.max(previousEnd, ends[endIndex]);
      endIndex += 1;
    }
    if (bareNumbers) {
      if (!bareNumbers.has(number)) continue;
    } else {
      const continuesList =
        previousEnd >= 0 &&
        match.index - previousEnd <= BARE_CUE_LOOKBEHIND &&
        BARE_LIST_SEPARATOR_RE.test(
          text
            .slice(previousEnd, match.index)
            .replace(MARKDOWN_DELIMITER_RE, ''),
        );
      const cued = BARE_CUE_RE.test(
        text
          .slice(Math.max(0, match.index - BARE_CUE_LOOKBEHIND), match.index)
          .replace(MARKDOWN_DELIMITER_RE, ''),
      );
      if (!continuesList && !cued) continue;
    }
    previousEnd = match.index + match[0].length;
    occurrences.push({
      start: match.index,
      end: match.index + match[0].length,
      form: 'bare',
      number,
    });
  }
  return occurrences;
}

export function scanGitHubReferenceOccurrences(
  text: string,
  options: {
    readonly bareNumbers?: ReadonlySet<number>;
  } = {},
): ScannedGitHubReferences {
  if (text.length > MAX_TEXT_LENGTH) {
    return { occurrences: [], complete: false };
  }
  const occurrences = collectOccurrences(text, options.bareNumbers).sort(
    (left, right) => left.start - right.start,
  );
  return {
    occurrences: occurrences.slice(0, MAX_OCCURRENCES),
    complete: occurrences.length <= MAX_OCCURRENCES,
  };
}

export function gitHubReferenceFromHref(
  href: string,
): { target: GitHubPreviewTarget; originalUrl: string } | null {
  const { occurrences } = scanGitHubReferenceOccurrences(href);
  const [occurrence] = occurrences;
  if (
    occurrences.length !== 1 ||
    occurrence.form !== 'url' ||
    occurrence.start !== 0 ||
    occurrence.end !== href.length
  ) {
    return null;
  }
  return { target: occurrence.target, originalUrl: occurrence.originalUrl };
}

export function gitHubReferenceLabel(
  target: GitHubPreviewTarget,
  shortRepository: { owner: string; repository: string } | null,
): string {
  const repository = `${target.owner}/${target.repository}`;
  if (target.kind === 'repository') return repository;
  const short =
    shortRepository !== null &&
    shortRepository.owner.toLowerCase() === target.owner &&
    shortRepository.repository.toLowerCase() === target.repository;
  return short ? `#${target.number}` : `${repository}#${target.number}`;
}

export function isGeneratedGitHubLabel(
  label: string,
  href: string,
  target: GitHubPreviewTarget,
): boolean {
  const trimmed = label.trim();
  if (trimmed === href) return true;
  const lower = trimmed.toLowerCase();
  const repository = `${target.owner}/${target.repository}`;
  if (target.kind === 'repository') return lower === repository;
  return (
    lower === `${repository}#${target.number}` || lower === `#${target.number}`
  );
}
