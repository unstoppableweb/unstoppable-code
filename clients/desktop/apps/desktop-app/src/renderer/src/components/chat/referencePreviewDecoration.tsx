import {
  Children,
  Fragment,
  useCallback,
  useMemo,
  type ReactNode,
} from 'react';
import { invalidateReferencePreviews } from '@canopy/app-state';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { scanReferenceOccurrences } from '@canopy/desktop-shared/lib/create-from-reference';
import {
  gitHubReferenceLabel,
  isGeneratedGitHubLabel,
  scanGitHubReferenceOccurrences,
  type GitHubReferenceOccurrence,
} from '@canopy/desktop-shared/lib/github-reference-occurrences';
import {
  findIssueLink,
  referenceEnrichmentModeOf,
  type GitHubPreviewTarget,
  type IssueReferenceResolution,
  type ReferenceEnrichmentMode,
} from '@canopy/protocol/reference-previews';
import {
  AmbiguousIssueReference,
  connectedIssueTrackers,
  GitHubReferencePreview,
  IssueReferencePreview,
  resolveIssueKeys,
  useGitHubOriginRepository,
  useGitHubPreviewConnected,
  useIssueReferenceRegistry,
  type IssueReferenceTracker,
} from '@canopy/ui-app';
import {
  GITHUB_CONNECTION_CHANGED_EVENT,
  ISSUE_TRACKER_SITES_CHANGED_EVENT,
  LINEAR_CONNECTION_CHANGED_EVENT,
} from '@/lib/integrationConnectionEvents';
import { mayChangeCanopyCloudIdentity } from '@/lib/canopyCloudAccountChange';
import type { ChatMarkdownFileTarget } from './chat-markdown-file-target';
import { useChatEnrichmentModes } from '@/lib/chat-enrichment-modes';

let invalidationWired = false;

export function ensureReferencePreviewInvalidation(): void {
  if (invalidationWired) return;
  invalidationWired = true;
  window.addEventListener(LINEAR_CONNECTION_CHANGED_EVENT, () =>
    invalidateReferencePreviews(undefined, 'linear'),
  );
  window.addEventListener(ISSUE_TRACKER_SITES_CHANGED_EVENT, () =>
    invalidateReferencePreviews(undefined, 'jira'),
  );
  window.addEventListener(GITHUB_CONNECTION_CHANGED_EVENT, () =>
    invalidateReferencePreviews(undefined, 'github'),
  );
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (event) => {
    if (mayChangeCanopyCloudIdentity(event)) invalidateReferencePreviews();
  });
}

export interface IssueCandidates {
  readonly keys: ReadonlySet<string>;
  readonly urls: boolean;
}

export interface IssueDecoration {
  readonly modeOf: (providerId: string) => ReferenceEnrichmentMode;
  readonly trackers: readonly IssueReferenceTracker[];
  readonly resolutions: ReadonlyMap<
    string,
    NonNullable<IssueReferenceResolution>
  > | null;
  readonly linkTrackers: readonly IssueReferenceTracker[];
}

type IssueOccurrence = ReturnType<
  typeof scanReferenceOccurrences
>['occurrences'][number];

function bareKey(
  text: string,
  occurrence: IssueOccurrence,
  trackers: readonly IssueReferenceTracker[],
): string | null {
  if (
    occurrence.originalUrl !== undefined ||
    occurrence.reference.kind !== 'issue-key'
  ) {
    return null;
  }
  const raw = text.slice(occurrence.start, occurrence.end);
  return trackers.some((tracker) => tracker.isIssueIdentifier(raw))
    ? occurrence.reference.identifier
    : null;
}

export function scanIssueCandidates(
  text: string,
  trackers: readonly IssueReferenceTracker[],
): IssueCandidates | null {
  const { occurrences, complete } = scanReferenceOccurrences(text, trackers);
  if (!complete) return null;
  const keys = new Set<string>();
  let urls = false;
  for (const occurrence of occurrences) {
    const key = bareKey(text, occurrence, trackers);
    if (key) keys.add(key);
    if (occurrence.reference.kind === 'issue-link') urls = true;
  }
  return keys.size > 0 || urls ? { keys, urls } : null;
}

function ambiguousMode(
  providerIds: readonly string[],
  modeOf: (providerId: string) => ReferenceEnrichmentMode,
): ReferenceEnrichmentMode {
  return providerIds.every((providerId) => modeOf(providerId) === 'replace')
    ? 'replace'
    : 'hover';
}

export function useIssueDecoration(
  candidates: IssueCandidates | null,
  projectId: string | null,
): IssueDecoration | null {
  const modes = useChatEnrichmentModes();
  const registry = useIssueReferenceRegistry();
  const modeOf = useCallback(
    (providerId: string): ReferenceEnrichmentMode =>
      referenceEnrichmentModeOf(modes, providerId),
    [modes],
  );
  const scanned = candidates !== null;
  const isEnabled = useCallback(
    (providerId: string): boolean => scanned && modeOf(providerId) !== 'off',
    [modeOf, scanned],
  );
  const catalogs = registry.useCatalogs(isEnabled, projectId);
  const choice = registry.useChoice(projectId);
  return useMemo((): IssueDecoration | null => {
    if (candidates === null) return null;
    const resolved = resolveIssueKeys(
      candidates.keys,
      registry.trackers,
      catalogs,
      choice,
    );
    const resolutions =
      resolved !== null && resolved.size > 0 ? resolved : null;
    const linkTrackers = candidates.urls
      ? connectedIssueTrackers(registry.trackers, catalogs)
      : [];
    return resolutions !== null || linkTrackers.length > 0
      ? { modeOf, trackers: registry.trackers, resolutions, linkTrackers }
      : null;
  }, [candidates, catalogs, choice, modeOf, registry.trackers]);
}

export interface GitHubCandidates {
  readonly qualified: boolean;
  readonly bareNumbers: ReadonlySet<number>;
}

export interface GitHubDecoration {
  readonly mode: ReferenceEnrichmentMode;
  readonly originRepository: {
    readonly owner: string;
    readonly repository: string;
  } | null;
  readonly bareNumbers: ReadonlySet<number>;
}

export function scanGitHubCandidates(text: string): GitHubCandidates | null {
  const { occurrences, complete } = scanGitHubReferenceOccurrences(text);
  if (!complete || occurrences.length === 0) return null;
  const bareNumbers = new Set<number>();
  for (const occurrence of occurrences) {
    if (occurrence.form === 'bare') bareNumbers.add(occurrence.number);
  }
  return {
    qualified: occurrences.some((occurrence) => occurrence.form !== 'bare'),
    bareNumbers,
  };
}

export function useGitHubDecoration(
  candidates: GitHubCandidates | null,
  target: ChatMarkdownFileTarget | null,
): GitHubDecoration | null {
  const mode = useChatEnrichmentModes().github;
  const connected =
    useGitHubPreviewConnected(mode !== 'off' && candidates !== null) === true;
  const origin = useMemo(
    () =>
      target
        ? {
            kind: 'worktree' as const,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
          }
        : null,
    [target],
  );
  const originRepository = useGitHubOriginRepository(connected ? origin : null);
  const resolved = origin === null ? null : originRepository;
  const eligible =
    connected &&
    candidates !== null &&
    resolved !== undefined &&
    (candidates.qualified ||
      (candidates.bareNumbers.size > 0 && resolved !== null));
  return useMemo(
    () =>
      eligible && resolved !== undefined
        ? {
            originRepository: resolved,
            mode,
            bareNumbers: candidates?.bareNumbers ?? new Set<number>(),
          }
        : null,
    [eligible, resolved, mode, candidates],
  );
}

interface GitHubPiece {
  readonly start: number;
  readonly end: number;
  readonly target: GitHubPreviewTarget;
  readonly href?: string;
}

function gitHubPiece(
  occurrence: GitHubReferenceOccurrence,
  github: GitHubDecoration,
): GitHubPiece | null {
  switch (occurrence.form) {
    case 'url':
      return { ...occurrence, href: occurrence.originalUrl };
    case 'qualified':
      return occurrence;
    case 'bare':
      return github.originRepository
        ? {
            start: occurrence.start,
            end: occurrence.end,
            target: {
              kind: 'item',
              ...github.originRepository,
              number: occurrence.number,
            },
          }
        : null;
  }
}

export function decorateReferences(
  text: string,
  keyPrefix: string,
  decorateText: (text: string) => ReactNode,
  issues: IssueDecoration | null,
  github: GitHubDecoration | null,
): ReactNode[] {
  const pieces: ReactNode[] = [];
  const references: { start: number; end: number; node: ReactNode }[] = [];
  const resolutions = issues?.resolutions ?? null;
  if (issues && resolutions) {
    const { occurrences, complete } = scanReferenceOccurrences(
      text,
      issues.trackers,
    );
    for (const occurrence of complete ? occurrences : []) {
      const key = bareKey(text, occurrence, issues.trackers);
      const resolution = key === null ? undefined : resolutions.get(key);
      if (key === null || resolution === undefined) continue;
      const raw = text.slice(occurrence.start, occurrence.end);
      const reactKey = `${keyPrefix}-issue-${occurrence.start}`;
      references.push({
        start: occurrence.start,
        end: occurrence.end,
        node:
          resolution.kind === 'provider' ? (
            <IssueReferencePreview
              key={reactKey}
              providerId={resolution.providerId}
              identifier={key}
              mode={issues.modeOf(resolution.providerId)}
            >
              {raw}
            </IssueReferencePreview>
          ) : (
            <AmbiguousIssueReference
              key={reactKey}
              providerIds={resolution.providerIds}
              identifier={key}
              mode={ambiguousMode(resolution.providerIds, issues.modeOf)}
            >
              {raw}
            </AmbiguousIssueReference>
          ),
      });
    }
  }
  if (github) {
    const { occurrences, complete } = scanGitHubReferenceOccurrences(text, {
      bareNumbers: github.bareNumbers,
    });
    for (const occurrence of complete ? occurrences : []) {
      const piece = gitHubPiece(occurrence, github);
      if (!piece) continue;
      const raw = text.slice(piece.start, piece.end);
      references.push({
        start: piece.start,
        end: piece.end,
        node: (
          <GitHubReferencePreview
            key={`${keyPrefix}-github-${piece.start}`}
            target={piece.target}
            mode={github.mode}
            href={piece.href}
            label={
              piece.href === undefined
                ? raw
                : gitHubReferenceLabel(piece.target, github.originRepository)
            }
          >
            {raw}
          </GitHubReferencePreview>
        ),
      });
    }
  }
  references.sort((left, right) => left.start - right.start);
  let cursor = 0;
  const pushText = (end: number): void => {
    if (end > cursor) {
      pieces.push(
        <Fragment key={`${keyPrefix}-text-${cursor}`}>
          {decorateText(text.slice(cursor, end))}
        </Fragment>,
      );
    }
  };
  for (const reference of references) {
    if (reference.start < cursor) continue;
    pushText(reference.start);
    pieces.push(reference.node);
    cursor = reference.end;
  }
  pushText(text.length);
  return pieces;
}

export function issueReferenceFromHref(
  href: string,
  trackers: readonly IssueReferenceTracker[],
): {
  readonly providerId: string;
  readonly identifier: string;
  readonly site: string;
} | null {
  return findIssueLink(href, trackers);
}

export function isGeneratedIssueLabel(
  children: ReactNode,
  href: string,
  identifier: string,
): boolean {
  const parts = Children.toArray(children);
  if (!parts.every((part) => typeof part === 'string')) return false;
  const label = parts.join('').trim();
  return label === href || label.toUpperCase() === identifier;
}

export function isGeneratedGitHubLinkLabel(
  children: ReactNode,
  href: string,
  target: GitHubPreviewTarget,
): boolean {
  const parts = Children.toArray(children);
  return (
    parts.every((part) => typeof part === 'string') &&
    isGeneratedGitHubLabel(parts.join(''), href, target)
  );
}
