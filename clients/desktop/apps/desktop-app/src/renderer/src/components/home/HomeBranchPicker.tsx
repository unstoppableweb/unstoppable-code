import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/shallow';
import {
  Picker,
  PickerList,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerOptionTrailing,
  PickerSearchHeader,
  PickerSearchCombobox,
  PickerSection,
  PickerSectionLabel,
  PickerState,
  PickerTab,
  PickerTabList,
  PickerTrigger,
  PickerTriggerChevron,
  PullRequestPickerOption,
  SOURCE_NO_COMMITS_HINT,
  Tooltip,
  WordBoundaryTruncatedText,
} from '@canopy/ui-shared';
import {
  scrollPickerOptionIntoView,
  usePickerActiveScrollIntent,
} from '@canopy/ui-shared/lib';
import {
  BranchIcon,
  GitHubIcon,
  GitPullRequestIcon,
  GlobeIcon,
  MacbookIcon,
  WorktreeIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  parsePullRequestReference,
  type ParsedPullRequestReference,
} from '@canopy/protocol/portable-tasks/pull-request-reference';
import {
  normalizePullRequestTitleQuery,
  PR_TITLE_SEARCH_MAX_INPUT_LENGTH,
} from '@canopy/desktop-shared/lib/pull-request-search';
import type {
  HomeBranchTargetsResponse,
  PullRequestSummary,
  RepoSlug,
} from '@canopy/desktop-shared/types';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorktreeNameForId } from '@/lib/worktreeNameForId';
import {
  homeSendUsesSourceHead,
  useHomeComposerStore,
  type HomeBranchTarget,
} from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useIssueTrackerAvailability } from '@/hooks/useIssueTrackerAvailability';
import {
  heldIssueTrackerLink,
  isLinkIntoTrackers,
  issueTrackerProviderOfLink,
  openIssueTrackerSettings,
  searchProjectIssueTrackers,
} from '@/lib/issueTrackers';
import { isJiraOffered } from '@/lib/offeredIssueTrackers';
import { issueTrackerCopy } from '@canopy/ui-app/issue-trackers';
import { IssueTrackerIcon } from '@canopy/ui-shared/icons';
import {
  issueTrackerSearchFailureMessage,
  type IssueTrackerIssueLink,
  type IssueTrackerIssueSummary,
} from '@canopy/protocol/issue-trackers';
import {
  GITHUB_CONNECTION_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';
import { probeGitHubConnected } from '@/lib/githubConnection';
import {
  resolveCreateFromReferenceInput,
  workspaceRepoPathForCreateFrom,
} from '@/lib/createFromSource';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  collapseBranchDuplicates,
  filterBranchesBySearch,
  getBranchProvenanceBadge,
} from '../worktree/branch-options';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { openGitHubSettings } from '@/lib/navigation/settings-destinations';

type HomeBranchTab = 'new' | 'prs' | 'branches' | 'issues';

type PrFetchState =
  | { status: 'loading' }
  | { status: 'loaded'; pullRequests: PullRequestSummary[] }
  | { status: 'error'; message: string };

type PrSearchState =
  | { status: 'idle' }
  | { status: 'searching'; requestKey: string }
  | {
      status: 'loaded';
      requestKey: string;
      pullRequests: PullRequestSummary[];
    }
  | { status: 'error'; requestKey: string; message: string };

type PrSearchView =
  | { status: 'idle' }
  | { status: 'searching' }
  | { status: 'loaded'; pullRequests: PullRequestSummary[] }
  | { status: 'error'; message: string };

type PrTitleQuery =
  | { kind: 'none' }
  | { kind: 'valid'; normalized: string; requestQuery: string }
  | { kind: 'invalid'; message: string };

interface PickerNavOption {
  key: string;
  onSelect: () => void;
}

const PICKER_TABS = [
  {
    id: 'new',
    label: 'Worktrees',
    ariaLabel: 'Worktrees',
    testid: 'home-branch-picker-tab-new',
  },
  {
    id: 'prs',
    label: 'PRs',
    ariaLabel: 'Pull requests',
    testid: 'home-branch-picker-tab-prs',
  },
  {
    id: 'branches',
    label: 'Branches',
    ariaLabel: 'Branches',
    testid: 'home-branch-picker-tab-branches',
  },
  {
    id: 'issues',
    label: 'Issues',
    ariaLabel: 'Issues',
    testid: 'home-branch-picker-tab-issues',
  },
] as const;

const WORKTREE_PICKER_TABS = PICKER_TABS.filter((tab) => tab.id !== 'new');

const ISSUE_SEARCH_DEBOUNCE_MS = 300;
const PR_TITLE_SEARCH_DEBOUNCE_MS = 300;
const PR_TITLE_SEARCH_MIN_INPUT_LENGTH = 2;
const PR_TITLE_SEARCH_RESULT_LIMIT = 20;
const PR_SEARCH_IDLE: PrSearchState = { status: 'idle' };

const EMPTY_PULL_REQUESTS: readonly PullRequestSummary[] = [];

function targetKey(target: HomeBranchTarget): string {
  if (target.kind === 'new-worktree') return 'new-worktree';
  if (target.kind === 'worktree') return `worktree:${target.worktreeId}`;
  if (target.kind === 'pr') return `pr:${target.number}`;
  if (target.kind === 'issue') {
    return issueOptionKey(target);
  }
  return `branch:${target.isRemote ? 'remote' : 'local'}:${target.branchName}`;
}

function issueOptionKey(
  issue: Pick<
    IssueTrackerIssueSummary,
    'providerId' | 'identifier' | 'branchName'
  >,
): string {
  return `issue:${issue.providerId}:${issue.identifier}:${issue.branchName}`;
}

function issueBranchTarget(issue: IssueTrackerIssueSummary): HomeBranchTarget {
  return {
    kind: 'issue',
    providerId: issue.providerId,
    identifier: issue.identifier,
    title: issue.title,
    branchName: issue.branchName,
  };
}

function tabForTarget(target: HomeBranchTarget): HomeBranchTab {
  if (target.kind === 'branch') return 'branches';
  if (target.kind === 'pr') return 'prs';
  if (target.kind === 'issue') return 'issues';
  return 'new';
}

function prMatchesSearch(pr: PullRequestSummary, needle: string): boolean {
  if (!needle) return true;
  const lower = needle.toLowerCase();
  return (
    String(pr.number).includes(needle) ||
    pr.title.toLowerCase().includes(lower) ||
    pr.authorLogin.toLowerCase().includes(lower)
  );
}

function prTitleQueryFor(search: string): PrTitleQuery {
  const trimmed = search.trim();
  if (trimmed.length < PR_TITLE_SEARCH_MIN_INPUT_LENGTH) {
    return { kind: 'none' };
  }
  try {
    const normalized = normalizePullRequestTitleQuery(trimmed);
    return {
      kind: 'valid',
      normalized,
      requestQuery: search,
    };
  } catch (err: unknown) {
    if (trimmed.length > PR_TITLE_SEARCH_MAX_INPUT_LENGTH) {
      return { kind: 'invalid', message: extractIpcErrorMessage(err) };
    }
    return { kind: 'none' };
  }
}
const LOCAL_BRANCH_TOOLTIP = 'Local branch';
const REMOTE_BRANCH_TOOLTIP = 'Remote branch';

function prMatchesReference(
  pr: PullRequestSummary,
  reference: ParsedPullRequestReference,
): boolean {
  if (pr.number !== reference.number) return false;
  if (reference.owner === undefined || reference.repo === undefined) {
    return true;
  }
  const parsedPrUrl = parsePullRequestReference(pr.url);
  return (
    parsedPrUrl !== null &&
    parsedPrUrl.owner?.toLowerCase() === reference.owner.toLowerCase() &&
    parsedPrUrl.repo?.toLowerCase() === reference.repo.toLowerCase() &&
    parsedPrUrl.number === reference.number
  );
}

export function HomeBranchPicker(): JSX.Element {
  return <BranchTargetPicker host={{ kind: 'home-draft' }} />;
}

export interface WorktreeBranchTargetPickerProps {
  workspaceId: string;
  currentBranch: string;
  branchTargets: HomeBranchTargetsResponse | null;
  onSelect: (target: HomeBranchTarget) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: RefObject<HTMLElement | null>;
  'data-testid'?: string;
}

export function WorktreeBranchTargetPicker(
  props: WorktreeBranchTargetPickerProps,
): JSX.Element {
  return <BranchTargetPicker host={{ kind: 'worktree', ...props }} />;
}

type BranchTargetPickerHost =
  | { kind: 'home-draft' }
  | ({ kind: 'worktree' } & WorktreeBranchTargetPickerProps);

function BranchTargetPicker({
  host,
}: {
  host: BranchTargetPickerHost;
}): JSX.Element {
  const worktreeHost = host.kind === 'worktree' ? host : null;
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = worktreeHost ? worktreeHost.open : localOpen;
  const setIsOpen = worktreeHost ? worktreeHost.onOpenChange : setLocalOpen;
  const pickerTabs = worktreeHost ? WORKTREE_PICKER_TABS : PICKER_TABS;
  const fallbackTab: HomeBranchTab = worktreeHost ? 'branches' : 'new';
  const [activeTab, setActiveTab] = useState<HomeBranchTab>('new');
  const [search, setSearch] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const {
    markActiveOptionScrollIntent,
    clearActiveOptionScrollIntent,
    consumeActiveOptionScrollIntent,
  } = usePickerActiveScrollIntent();

  const projects = useProjectsStore((s) => s.projects);
  const homeDraft = useHomeComposerStore(
    useShallow((s) => ({
      workspaceId: s.workspaceId,
      branchTarget: s.branchTarget,
      branchTargets: s.branchTargets,
      newWorktreeBaseTarget: s.newWorktreeBaseTarget,
      setBranchTarget: s.setBranchTarget,
      workspaceSelectionExplicit: s.workspaceSelectionExplicit,
      setPickedIssue: s.setPickedIssue,
      pendingCreateFromReference: s.pendingCreateFromReference,
      setPendingCreateFromReference: s.setPendingCreateFromReference,
      pendingBranchPickerRequest: s.pendingBranchPickerRequest,
    })),
  );
  const workspaceId = worktreeHost
    ? worktreeHost.workspaceId
    : homeDraft.workspaceId;
  const branchTarget: HomeBranchTarget = worktreeHost
    ? {
        kind: 'branch',
        branchName: worktreeHost.currentBranch,
        isRemote: false,
      }
    : homeDraft.branchTarget;
  const selectedWorktreeName = useWorktreeNameForId({
    projects,
    projectId: workspaceId ?? undefined,
    worktreeId: branchTarget.kind === 'worktree' ? branchTarget.worktreeId : '',
    liveName: (row) => row.branchName ?? row.displayName,
  });
  const branchTargets = worktreeHost
    ? worktreeHost.branchTargets
    : homeDraft.branchTargets;
  const setBranchTarget = worktreeHost
    ? worktreeHost.onSelect
    : homeDraft.setBranchTarget;
  const pendingCreateFromReference = worktreeHost
    ? null
    : homeDraft.pendingCreateFromReference;
  const pendingBranchPickerRequest = worktreeHost
    ? null
    : homeDraft.pendingBranchPickerRequest;
  const { setPendingCreateFromReference, setPickedIssue } = homeDraft;
  const issueProjectId =
    worktreeHost || homeDraft.workspaceSelectionExplicit ? workspaceId : null;

  const project = useMemo(
    () => projects.find((candidate) => candidate.id === workspaceId) ?? null,
    [projects, workspaceId],
  );
  const repoPath = useMemo(
    () => (project ? workspaceRepoPathForCreateFrom(project) : null),
    [project],
  );
  const allWorktrees = useMemo(
    () => (project && project.type !== 'cowork' ? project.worktrees : []),
    [project],
  );

  const issueTrackers = useIssueTrackerAvailability(issueProjectId);
  const issuesAvailable = issueTrackers.available;
  const trackerCount = issueTrackers.providers.length;
  const issueAvailabilitySettled = issueTrackers.providers.every(
    (entry) => entry.tokenLoaded && !entry.statusPending,
  );
  const issueCopyProviders = useMemo(
    () =>
      issueTrackers.connected.length > 0
        ? issueTrackers.connected
        : issueTrackers.providers.map((entry) => entry.provider),
    [issueTrackers],
  );
  const issueCopy = issueTrackerCopy(issueCopyProviders);

  const filteredWorktrees = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return allWorktrees;
    return allWorktrees.filter((worktree) =>
      worktree.branchName.toLowerCase().includes(needle),
    );
  }, [allWorktrees, search]);

  const allOtherBranches = useMemo(() => {
    if (!branchTargets || branchTargets.supported === false) {
      return [];
    }
    return collapseBranchDuplicates(branchTargets.branches).filter(
      (branch) => !branch.isUsedByWorktree && !branch.isCurrent,
    );
  }, [branchTargets]);
  const otherBranches = useMemo(
    () => filterBranchesBySearch(allOtherBranches, search),
    [allOtherBranches, search],
  );

  const [prCache, setPrCache] = useState<Record<string, PrFetchState>>({});
  const prFetchStartedRef = useRef<Set<string>>(new Set());
  const [prResolving, setPrResolving] = useState(false);
  const [prResolveError, setPrResolveError] = useState<string | null>(null);
  const [noWorkspaceMatch, setNoWorkspaceMatch] = useState<{
    attemptKey: string;
    owner: string;
    repo: string;
  } | null>(null);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);

  const [githubAuthNonce, setGithubAuthNonce] = useState(0);
  const githubAuthGenerationRef = useRef(0);
  const prListKey =
    workspaceId && repoPath
      ? JSON.stringify([workspaceId, repoPath, githubAuthNonce])
      : null;
  useEffect(() => {
    return subscribeToConnectionChange(
      GITHUB_CONNECTION_CHANGED_EVENT,
      (): void => {
        githubAuthGenerationRef.current += 1;
        prFetchStartedRef.current.clear();
        setPrCache({});
        setGithubConnected(null);
        setGithubAuthNonce((nonce) => nonce + 1);
      },
    );
  }, []);

  useEffect(() => {
    if (!isOpen || activeTab !== 'prs' || !prListKey || !repoPath) {
      return;
    }
    if (prFetchStartedRef.current.has(prListKey)) {
      return;
    }
    prFetchStartedRef.current.add(prListKey);
    const targetListKey = prListKey;
    const targetRepoPath = repoPath;
    const generation = githubAuthGenerationRef.current;
    setPrCache((prev) => ({
      ...prev,
      [targetListKey]: { status: 'loading' },
    }));
    void (async (): Promise<void> => {
      try {
        const response = await window.api.listPullRequests({
          repoPath: targetRepoPath,
        });
        if (githubAuthGenerationRef.current !== generation) return;
        setPrCache((prev) => ({
          ...prev,
          [targetListKey]: {
            status: 'loaded',
            pullRequests: response.pullRequests,
          },
        }));
      } catch (err: unknown) {
        if (githubAuthGenerationRef.current !== generation) return;
        setPrCache((prev) => ({
          ...prev,
          [targetListKey]: {
            status: 'error',
            message: extractIpcErrorMessage(err),
          },
        }));
      }
    })();
  }, [isOpen, activeTab, prListKey, repoPath]);

  const prState = prListKey ? prCache[prListKey] : undefined;
  const loadedPrs = useMemo(
    () =>
      prState?.status === 'loaded' ? prState.pullRequests : EMPTY_PULL_REQUESTS,
    [prState],
  );
  const parsedPrReference = parsePullRequestReference(search);
  const pastedForeignRepoKey =
    parsedPrReference &&
    parsedPrReference.owner !== undefined &&
    parsedPrReference.repo !== undefined
      ? `${parsedPrReference.owner.toLowerCase()}/${parsedPrReference.repo.toLowerCase()}`
      : null;
  const pastedAttemptKey =
    pastedForeignRepoKey !== null && parsedPrReference !== null
      ? `${pastedForeignRepoKey}/${parsedPrReference.number}`
      : null;
  const pastedForeignOwner = parsedPrReference?.owner ?? null;
  const pastedForeignRepo = parsedPrReference?.repo ?? null;
  const filteredPrs = useMemo(() => {
    if (parsedPrReference) {
      return loadedPrs.filter((pr) =>
        prMatchesReference(pr, parsedPrReference),
      );
    }
    return loadedPrs.filter((pr) => prMatchesSearch(pr, search.trim()));
  }, [loadedPrs, search, parsedPrReference]);
  const showPrResolveRow =
    repoPath !== null &&
    parsedPrReference !== null &&
    !loadedPrs.some((pr) => prMatchesReference(pr, parsedPrReference));
  const prListSettled =
    prState?.status === 'loaded' || prState?.status === 'error';
  const addWorkspaceOfferVisible =
    repoPath !== null &&
    prListSettled &&
    pastedAttemptKey !== null &&
    noWorkspaceMatch !== null &&
    noWorkspaceMatch.attemptKey === pastedAttemptKey;
  const prResolveRowVisible =
    showPrResolveRow && prListSettled && !addWorkspaceOfferVisible;

  const prTitleQuery = useMemo(() => prTitleQueryFor(search), [search]);
  const prSearchContextEligible =
    isOpen &&
    activeTab === 'prs' &&
    workspaceId !== null &&
    repoPath !== null &&
    prState?.status === 'loaded' &&
    parsedPrReference === null &&
    filteredPrs.length === 0;
  const prSearchRequest =
    prSearchContextEligible &&
    repoPath !== null &&
    prTitleQuery.kind === 'valid'
      ? {
          key: JSON.stringify([
            workspaceId,
            repoPath,
            prTitleQuery.normalized,
            search,
            githubAuthNonce,
          ]),
          repoPath,
          query: prTitleQuery.requestQuery,
        }
      : null;
  const prSearchKey = prSearchRequest?.key ?? null;
  const prSearchRepoPath = prSearchRequest?.repoPath ?? null;
  const prSearchQuery = prSearchRequest?.query ?? null;
  const [prSearch, setPrSearch] = useState<PrSearchState>(PR_SEARCH_IDLE);
  const prSearchSeqRef = useRef(0);
  useEffect(() => {
    if (
      prSearchKey === null ||
      prSearchRepoPath === null ||
      prSearchQuery === null
    ) {
      prSearchSeqRef.current += 1;
      setPrSearch(PR_SEARCH_IDLE);
      return;
    }
    const seq = ++prSearchSeqRef.current;
    setPrSearch({ status: 'searching', requestKey: prSearchKey });
    const timer = window.setTimeout(() => {
      void (async (): Promise<void> => {
        try {
          const response = await window.api.searchPullRequests({
            repoPath: prSearchRepoPath,
            query: prSearchQuery,
          });
          if (prSearchSeqRef.current !== seq) return;
          setPrSearch({
            status: 'loaded',
            requestKey: prSearchKey,
            pullRequests: response.pullRequests,
          });
        } catch (err: unknown) {
          if (prSearchSeqRef.current !== seq) return;
          setPrSearch({
            status: 'error',
            requestKey: prSearchKey,
            message: extractIpcErrorMessage(err),
          });
        }
      })();
    }, PR_TITLE_SEARCH_DEBOUNCE_MS);
    return (): void => {
      prSearchSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [prSearchKey, prSearchRepoPath, prSearchQuery]);

  const prSearchView = useMemo((): PrSearchView => {
    if (prSearchContextEligible && prTitleQuery.kind === 'invalid') {
      return { status: 'error', message: prTitleQuery.message };
    }
    if (prSearchKey === null) return { status: 'idle' };
    if (prSearch.status === 'idle' || prSearch.requestKey !== prSearchKey) {
      return { status: 'searching' };
    }
    if (prSearch.status === 'loaded') {
      const seen = new Set(filteredPrs.map((pr) => pr.number));
      const pullRequests: PullRequestSummary[] = [];
      for (const pr of prSearch.pullRequests) {
        if (seen.has(pr.number)) continue;
        seen.add(pr.number);
        pullRequests.push(pr);
        if (pullRequests.length === PR_TITLE_SEARCH_RESULT_LIMIT) break;
      }
      return { status: 'loaded', pullRequests };
    }
    if (prSearch.status === 'error') {
      return { status: 'error', message: prSearch.message };
    }
    return { status: 'searching' };
  }, [
    prSearchContextEligible,
    prTitleQuery,
    prSearchKey,
    prSearch,
    filteredPrs,
  ]);
  const prSearchResults =
    prSearchView.status === 'loaded'
      ? prSearchView.pullRequests
      : EMPTY_PULL_REQUESTS;

  useEffect(() => {
    if (
      !isOpen ||
      activeTab !== 'prs' ||
      prState?.status !== 'error' ||
      githubConnected !== null
    ) {
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      const connection = await probeGitHubConnected();
      if (cancelled) return;
      if (connection !== 'unknown')
        setGithubConnected(connection === 'connected');
    })();
    return (): void => {
      cancelled = true;
    };
  }, [isOpen, activeTab, prState?.status, githubConnected]);

  const prConnectRowVisible =
    repoPath !== null &&
    prState?.status === 'error' &&
    githubConnected === false;

  const switchAttemptKeyRef = useRef<string | null>(null);
  const createFromResumeOriginRef = useRef<string | null>(null);
  const pendingResumeReferenceRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      worktreeHost !== null ||
      !isOpen ||
      pastedAttemptKey === null ||
      pastedForeignRepoKey === null ||
      switchAttemptKeyRef.current === pastedAttemptKey
    ) {
      return;
    }
    switchAttemptKeyRef.current = pastedAttemptKey;
    const attemptKey = pastedAttemptKey;

    let cancelled = false;
    void (async (): Promise<void> => {
      const slugMatchesReference = (slug: RepoSlug | null): boolean =>
        slug !== null &&
        `${slug.owner.toLowerCase()}/${slug.repo.toLowerCase()}` ===
          pastedForeignRepoKey;

      let currentSlug: RepoSlug | null = null;
      if (repoPath) {
        try {
          currentSlug = await window.api.getRepoSlug({ repoPath });
        } catch {
          currentSlug = null;
        }
      }
      if (cancelled) return;
      if (slugMatchesReference(currentSlug)) return;

      const candidates: { id: string; repoPath: string }[] = [];
      for (const candidate of projects) {
        if (candidate.id === workspaceId) continue;
        const candidateRepoPath = workspaceRepoPathForCreateFrom(candidate);
        if (candidateRepoPath === null) continue;
        candidates.push({ id: candidate.id, repoPath: candidateRepoPath });
      }

      const resolved = await Promise.all(
        candidates.map(
          async (candidate): Promise<{ id: string; slug: RepoSlug | null }> => {
            try {
              return {
                id: candidate.id,
                slug: await window.api.getRepoSlug({
                  repoPath: candidate.repoPath,
                }),
              };
            } catch {
              return { id: candidate.id, slug: null };
            }
          },
        ),
      );
      if (cancelled) return;

      const match = resolved.find((entry) => slugMatchesReference(entry.slug));
      if (!match) {
        if (pastedForeignOwner !== null && pastedForeignRepo !== null) {
          setNoWorkspaceMatch({
            attemptKey,
            owner: pastedForeignOwner,
            repo: pastedForeignRepo,
          });
        }
        return;
      }

      useHomeComposerStore.getState().selectWorkspace(match.id);
      setActiveTab('prs');
      setActiveIndex(0);
    })();

    return (): void => {
      cancelled = true;
    };
  }, [
    worktreeHost,
    isOpen,
    pastedAttemptKey,
    pastedForeignRepoKey,
    pastedForeignOwner,
    pastedForeignRepo,
    workspaceId,
    repoPath,
    projects,
  ]);

  const [issueResults, setIssueResults] = useState<IssueTrackerIssueSummary[]>(
    [],
  );
  const [issueFailure, setIssueFailure] = useState<string | null>(null);
  const [issueSearching, setIssueSearching] = useState(false);
  const [pastedIssueLink, setPastedIssueLink] =
    useState<IssueTrackerIssueLink | null>(null);
  const linkedProviderId = issueTrackerProviderOfLink(
    pastedIssueLink,
    search.trim(),
  );
  const issuesSearchable =
    issuesAvailable ||
    issueTrackers.openable.some((tracker) => tracker.id === linkedProviderId);
  const issueSeqRef = useRef(0);
  useEffect(() => {
    if (!isOpen || activeTab !== 'issues' || !issuesSearchable) {
      return;
    }
    const trimmed = search.trim();
    if (trimmed.length === 0) {
      issueSeqRef.current += 1;
      setIssueSearching(false);
      setIssueFailure(null);
      setIssueResults([]);
      return;
    }
    const seq = ++issueSeqRef.current;
    setIssueSearching(true);
    const timer = window.setTimeout(() => {
      void (async (): Promise<void> => {
        let results: IssueTrackerIssueSummary[] = [];
        let failure: string | null = null;
        try {
          const response = await searchProjectIssueTrackers(trimmed, {
            projectId: issueProjectId,
            providerId: linkedProviderId,
            trackerCount,
          });
          results = response.issues;
          if (isJiraOffered())
            failure =
              response.failures.map(issueTrackerSearchFailureMessage)[0] ??
              null;
        } catch {
          results = [];
          if (isJiraOffered()) failure = issueCopy.searchUnavailable;
        }
        if (issueSeqRef.current !== seq) return;
        setIssueFailure(failure);
        setIssueResults(results);
        setIssueSearching(false);
      })();
    }, ISSUE_SEARCH_DEBOUNCE_MS);
    return (): void => {
      issueSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [
    isOpen,
    activeTab,
    issuesSearchable,
    search,
    issueProjectId,
    linkedProviderId,
    trackerCount,
    issueCopy.searchUnavailable,
  ]);

  const returnFocusRef = worktreeHost?.anchorRef ?? buttonRef;
  const closePicker = useCallback((): void => {
    setIsOpen(false);
    returnFocusRef.current?.focus();
  }, [returnFocusRef, setIsOpen]);

  const commitTarget = useCallback(
    (target: HomeBranchTarget): void => {
      setBranchTarget(target);
      closePicker();
    },
    [setBranchTarget, closePicker],
  );

  const commitIssue = useCallback(
    (issue: IssueTrackerIssueSummary): void => {
      commitTarget(issueBranchTarget(issue));
      if (!worktreeHost) setPickedIssue(issue);
    },
    [commitTarget, setPickedIssue, worktreeHost],
  );

  const commitPullRequest = useCallback(
    (pr: PullRequestSummary): void => {
      commitTarget({
        kind: 'pr',
        number: pr.number,
        title: pr.title,
        headRefName: pr.headRefName,
        url: pr.url,
      });
    },
    [commitTarget],
  );

  const openGitHubConnectSettings = useCallback((): void => {
    openGitHubSettings();
    closePicker();
  }, [closePicker]);
  const issueConnectOptions = useMemo(
    () =>
      issueCopyProviders.map((provider, index) => ({
        key: index === 0 ? 'issues-connect' : `issues-connect-${provider.id}`,
        provider,
        onSelect: (): void => {
          openIssueTrackerSettings(provider.id);
          closePicker();
        },
      })),
    [closePicker, issueCopyProviders],
  );

  const pickerSessionRef = useRef(0);
  useEffect((): void => {
    if (!isOpen) pickerSessionRef.current += 1;
  }, [isOpen]);
  useEffect(
    () => (): void => {
      pickerSessionRef.current += 1;
    },
    [workspaceId, setBranchTarget],
  );

  const handleResolvePr = useCallback(async (): Promise<void> => {
    if (!repoPath) return;
    const session = pickerSessionRef.current;
    setPrResolving(true);
    setPrResolveError(null);
    try {
      const pr = await window.api.resolvePullRequest({
        repoPath,
        reference: search.trim(),
      });
      if (pickerSessionRef.current !== session) return;
      commitTarget({
        kind: 'pr',
        number: pr.number,
        title: pr.title,
        headRefName: pr.headRefName,
        url: pr.url,
      });
    } catch (err: unknown) {
      setPrResolveError(extractIpcErrorMessage(err));
    } finally {
      setPrResolving(false);
    }
  }, [repoPath, search, commitTarget]);

  const handleOfferAddWorkspace = useCallback((): void => {
    if (!noWorkspaceMatch) return;
    const openPersonalCloneDialog = (): void => {
      createFromResumeOriginRef.current = workspaceId;
      setPendingCreateFromReference(search.trim());
      useNavigationStore.getState().openAddWorkspaceModal({
        initialRepoUrl: `https://github.com/${noWorkspaceMatch.owner}/${noWorkspaceMatch.repo}`,
      });
      closePicker();
    };
    const currentContext = useWorkspaceContextStore.getState().state.context;
    if (currentContext.kind !== 'organization') {
      openPersonalCloneDialog();
      return;
    }
    void useWorkspaceContextStore
      .getState()
      .setContext({ kind: 'personal' })
      .then(openPersonalCloneDialog)
      .catch((error: unknown): void => {
        setPrResolveError(extractIpcErrorMessage(error));
      });
  }, [
    noWorkspaceMatch,
    workspaceId,
    search,
    setPendingCreateFromReference,
    closePicker,
  ]);

  useEffect(() => {
    if (!pendingCreateFromReference) return;
    if (createFromResumeOriginRef.current === workspaceId) return;
    createFromResumeOriginRef.current = null;
    pendingResumeReferenceRef.current = pendingCreateFromReference;
    setPendingCreateFromReference(null);
    setIsOpen(true);
  }, [
    pendingCreateFromReference,
    workspaceId,
    setPendingCreateFromReference,
    setIsOpen,
  ]);

  const pendingTabRequestRef = useRef<HomeBranchTab | null>(null);
  const pendingGrantRef = useRef<HomeBranchTab | null>(null);
  const [highlightedTab, setHighlightedTab] = useState<HomeBranchTab | null>(
    null,
  );

  const landStagedTab = (requestedTab: HomeBranchTab): void => {
    if (requestedTab === 'issues' && !issueAvailabilitySettled) {
      setActiveTab(requestedTab);
      setActiveIndex(0);
      pendingGrantRef.current = requestedTab;
      return;
    }
    const grantedTab =
      requestedTab === 'issues' && !issuesAvailable ? 'new' : requestedTab;
    setActiveTab(grantedTab);
    setActiveIndex(0);
    setHighlightedTab(grantedTab === requestedTab ? requestedTab : null);
  };

  useEffect(() => {
    if (!pendingBranchPickerRequest) return;
    useHomeComposerStore.getState().consumeBranchPickerRequest();
    const requestedTab: HomeBranchTab = pendingBranchPickerRequest.tab;
    if (isOpen) {
      landStagedTab(requestedTab);
      return;
    }
    pendingTabRequestRef.current = requestedTab;
    setIsOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingBranchPickerRequest]);

  useEffect(() => {
    if (pendingGrantRef.current === null) return;
    if (!isOpen) {
      pendingGrantRef.current = null;
      return;
    }
    if (!issueAvailabilitySettled) return;
    const requested = pendingGrantRef.current;
    pendingGrantRef.current = null;
    if (requested !== 'issues' || activeTab !== 'issues') return;
    if (issuesAvailable) {
      setHighlightedTab('issues');
    } else {
      setActiveTab('new');
      setActiveIndex(0);
    }
  }, [issueAvailabilitySettled, issuesAvailable, activeTab, isOpen]);

  useEffect(() => {
    if (highlightedTab === null) return;
    const timer = window.setTimeout(() => setHighlightedTab(null), 2500);
    return (): void => window.clearTimeout(timer);
  }, [highlightedTab]);

  const navOptions = useMemo((): PickerNavOption[] => {
    if (activeTab === 'new') {
      return [
        {
          key: 'new-worktree',
          onSelect: (): void => commitTarget({ kind: 'new-worktree' }),
        },
        ...filteredWorktrees.map((worktree): PickerNavOption => ({
          key: `worktree:${worktree.uuid}`,
          onSelect: (): void =>
            commitTarget({ kind: 'worktree', worktreeId: worktree.uuid }),
        })),
      ];
    }
    if (activeTab === 'branches') {
      return otherBranches.map((branch): PickerNavOption => ({
        key: `branch:${branch.isRemote ? 'remote' : 'local'}:${branch.name}`,
        onSelect: (): void =>
          commitTarget({
            kind: 'branch',
            branchName: branch.name,
            isRemote: branch.isRemote,
          }),
      }));
    }
    if (activeTab === 'prs') {
      const options: PickerNavOption[] = [...filteredPrs, ...prSearchResults]
        .filter((pr) => !pr.isCrossRepo)
        .map((pr): PickerNavOption => ({
          key: `pr:${pr.number}`,
          onSelect: (): void => commitPullRequest(pr),
        }));
      if (prConnectRowVisible) {
        options.push({
          key: 'pr-connect',
          onSelect: openGitHubConnectSettings,
        });
      }
      if (addWorkspaceOfferVisible) {
        options.push({
          key: 'pr-add-workspace',
          onSelect: handleOfferAddWorkspace,
        });
      }
      if (prResolveRowVisible) {
        options.push({
          key: 'pr-resolve',
          onSelect: (): void => void handleResolvePr(),
        });
      }
      return options;
    }
    if (!issuesSearchable) {
      return issueConnectOptions.map(({ key, onSelect }) => ({
        key,
        onSelect,
      }));
    }
    return issueResults.map((issue): PickerNavOption => ({
      key: issueOptionKey(issue),
      onSelect: (): void => commitIssue(issue),
    }));
  }, [
    activeTab,
    filteredWorktrees,
    otherBranches,
    filteredPrs,
    prSearchResults,
    prConnectRowVisible,
    prResolveRowVisible,
    addWorkspaceOfferVisible,
    issuesSearchable,
    issueResults,
    commitTarget,
    commitIssue,
    commitPullRequest,
    openGitHubConnectSettings,
    issueConnectOptions,
    handleResolvePr,
    handleOfferAddWorkspace,
  ]);

  const navIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    navOptions.forEach((option, index) => map.set(option.key, index));
    return map;
  }, [navOptions]);
  const activeKey = navOptions[activeIndex]?.key ?? null;

  function setActiveKey(key: string): void {
    clearActiveOptionScrollIntent();
    const index = navIndexByKey.get(key);
    if (index !== undefined) setActiveIndex(index);
  }

  useEffect(() => {
    if (!isOpen) return;
    setPrResolveError(null);
    setGithubConnected(null);
    switchAttemptKeyRef.current = null;
    setNoWorkspaceMatch(null);

    const resumeReference = pendingResumeReferenceRef.current;
    pendingResumeReferenceRef.current = null;
    if (resumeReference) {
      setSearch(resumeReference);
      setPastedIssueLink(null);
      setActiveTab('prs');
      setActiveIndex(0);
      searchRef.current?.focus();
      return;
    }

    const requestedTab = pendingTabRequestRef.current;
    pendingTabRequestRef.current = null;
    if (requestedTab) {
      setSearch('');
      setPastedIssueLink(null);
      landStagedTab(requestedTab);
      searchRef.current?.focus();
      return;
    }

    setSearch('');
    setPastedIssueLink(null);
    const targetTab = tabForTarget(branchTarget);
    const nextTab =
      targetTab === 'issues' && !issuesAvailable ? fallbackTab : targetTab;
    setActiveTab(nextTab);

    const selectedKey = targetKey(branchTarget);
    const keys =
      nextTab === 'new'
        ? ['new-worktree', ...allWorktrees.map((wt) => `worktree:${wt.uuid}`)]
        : nextTab === 'branches'
          ? allOtherBranches.map(
              (b) => `branch:${b.isRemote ? 'remote' : 'local'}:${b.name}`,
            )
          : nextTab === 'prs'
            ? loadedPrs
                .filter((pr) => !pr.isCrossRepo)
                .map((pr) => `pr:${pr.number}`)
            : issueResults.map(issueOptionKey);
    const restoredIndex = keys.findIndex((key) => key === selectedKey);
    markActiveOptionScrollIntent(
      restoredIndex >= 0 ? keys[restoredIndex] : undefined,
    );
    setActiveIndex(restoredIndex >= 0 ? restoredIndex : 0);
    searchRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open-time snapshot only
  }, [isOpen, markActiveOptionScrollIntent]);

  useEffect(() => {
    if (!isOpen || !activeKey) return;
    if (!consumeActiveOptionScrollIntent(activeKey)) return;
    scrollPickerOptionIntoView(listRef.current, activeKey, 'data-option-key');
  }, [isOpen, activeKey, consumeActiveOptionScrollIntent]);

  function handleSearchChange(value: string): void {
    const { detected, referenceQuery } = resolveCreateFromReferenceInput(
      value,
      issuesAvailable || isLinkIntoTrackers(value, issueTrackers.openable),
    );
    setSearch(referenceQuery);
    setPastedIssueLink((held) => heldIssueTrackerLink(held, value));
    setActiveIndex(0);
    setNoWorkspaceMatch(null);
    if (!detected) return;
    if (detected.mode === 'pr') {
      const parsedReference = parsePullRequestReference(detected.value);
      const isUnambiguousPrReference =
        (parsedReference?.owner !== undefined &&
          parsedReference?.repo !== undefined) ||
        detected.value.startsWith('#');
      if (isUnambiguousPrReference) {
        setActiveTab('prs');
      }
    } else if (detected.mode === 'issue') {
      setActiveTab('issues');
    }
  }

  function selectTab(tab: HomeBranchTab): void {
    setActiveTab(tab);
    setActiveIndex(0);
  }

  function handleTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ): void {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % pickerTabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + pickerTabs.length) % pickerTabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = pickerTabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = pickerTabs[nextIndex];
    selectTab(nextTab.id);
    const nextButton = tabRefs.current[nextIndex];
    nextButton?.focus();
    nextButton?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function selectedLabel(): string {
    if (branchTarget.kind === 'new-worktree') {
      return 'New worktree';
    }
    if (branchTarget.kind === 'worktree') {
      return selectedWorktreeName;
    }
    if (branchTarget.kind === 'pr') {
      return `PR #${branchTarget.number}`;
    }
    if (branchTarget.kind === 'issue') {
      return branchTarget.identifier;
    }
    return branchTarget.branchName;
  }

  const triggerIconKind: 'worktree' | 'branch' | 'pr' | 'issue' =
    branchTarget.kind === 'pr'
      ? 'pr'
      : branchTarget.kind === 'issue'
        ? 'issue'
        : branchTarget.kind === 'new-worktree' ||
            branchTarget.kind === 'worktree'
          ? 'worktree'
          : 'branch';
  const triggerLabel = selectedLabel();
  const sourceHeadUnborn = !worktreeHost && branchTargets?.headUnborn === true;
  const newWorktreeNeedsCommit =
    sourceHeadUnborn &&
    homeSendUsesSourceHead({
      projectType: project?.type,
      branchTarget: { kind: 'new-worktree' },
      newWorktreeBaseTarget: homeDraft.newWorktreeBaseTarget,
      branches: branchTargets?.branches ?? [],
      defaultBranch: branchTargets?.defaultBranch,
    });
  const selectionNeedsCommit =
    sourceHeadUnborn &&
    homeSendUsesSourceHead({
      projectType: project?.type,
      branchTarget,
      newWorktreeBaseTarget: homeDraft.newWorktreeBaseTarget,
      branches: branchTargets?.branches ?? [],
      defaultBranch: branchTargets?.defaultBranch,
    });

  function renderPullRequestOption(pr: PullRequestSummary): JSX.Element {
    const key = `pr:${pr.number}`;
    return (
      <PullRequestPickerOption
        key={pr.number}
        pullRequest={pr}
        optionKey={key}
        optionId={`home-branch-picker-option-${key}`}
        testId={`home-branch-picker-pr-${pr.number}`}
        active={activeKey === key}
        selected={
          branchTarget.kind === 'pr' && branchTarget.number === pr.number
        }
        onSelect={() => commitPullRequest(pr)}
        onActivate={() => setActiveKey(key)}
      />
    );
  }

  const searchPlaceholder =
    activeTab === 'prs'
      ? 'Search pull requests…'
      : activeTab === 'branches'
        ? 'Search branches…'
        : activeTab === 'issues'
          ? issueCopy.issuesPlaceholder
          : 'Search worktrees…';

  const menu = (
    <Picker
      id="home-branch-picker-menu"
      open={isOpen}
      onOpenChange={setIsOpen}
      anchorRef={worktreeHost?.anchorRef ?? buttonRef}
      returnFocusRef={worktreeHost?.anchorRef}
      placement="bottom-left"
      minimumWidth="18.5rem"
      heightLimit={384}
      initialFocusRef={searchRef}
      role="dialog"
      aria-modal="false"
      aria-label="Select branch target"
      data-testid={worktreeHost?.['data-testid'] ?? 'home-branch-picker-menu'}
    >
      <PickerSearchHeader>
        <PickerSearchCombobox
          ref={searchRef}
          type="text"
          value={search}
          onChange={(event) => handleSearchChange(event.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          keyboard={{
            keys: navOptions.map(({ key }) => key),
            activeKey,
            onActiveKeyChange: (key) => {
              markActiveOptionScrollIntent();
              setActiveIndex(
                navOptions.findIndex((option) => option.key === key),
              );
            },
            onPick: (key) =>
              navOptions.find((option) => option.key === key)?.onSelect(),
            onEscape: closePicker,
          }}
          listId="home-branch-picker-options"
          activeDescendant={
            activeKey ? `home-branch-picker-option-${activeKey}` : undefined
          }
          data-testid="home-branch-picker-search"
        />
      </PickerSearchHeader>

      <PickerTabList aria-label="Branch target sources">
        {pickerTabs.map((tab, index) => {
          const isActive = activeTab === tab.id;
          return (
            <PickerTab
              key={tab.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              id={`home-branch-picker-tab-${tab.id}-control`}
              role="tab"
              aria-selected={isActive}
              aria-controls="home-branch-picker-options"
              aria-label={tab.ariaLabel}
              tabIndex={isActive ? 0 : -1}
              active={isActive}
              onClick={() => selectTab(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              data-testid={tab.testid}
              highlighted={highlightedTab === tab.id}
            >
              {tab.label}
            </PickerTab>
          );
        })}
      </PickerTabList>

      <PickerList
        ref={listRef}
        id="home-branch-picker-options"
        aria-label="Select branch target"
        aria-labelledby={`home-branch-picker-tab-${activeTab}-control`}
        data-testid="home-branch-picker-list"
      >
        {activeTab === 'new' && (
          <PickerOption
            role="option"
            id="home-branch-picker-option-new-worktree"
            aria-selected={branchTarget.kind === 'new-worktree'}
            tabIndex={-1}
            onClick={() => commitTarget({ kind: 'new-worktree' })}
            onMouseEnter={() => setActiveKey('new-worktree')}
            data-testid="home-branch-picker-new-worktree"
            active={activeKey === 'new-worktree'}
            selected={branchTarget.kind === 'new-worktree'}
          >
            <PickerOptionLeading>
              <WorktreeIcon />
            </PickerOptionLeading>
            <PickerOptionContent>
              <PickerOptionLabel>New worktree</PickerOptionLabel>
              {newWorktreeNeedsCommit && (
                <PickerOptionDescription data-testid="home-branch-picker-new-worktree-no-commits">
                  {SOURCE_NO_COMMITS_HINT}
                </PickerOptionDescription>
              )}
            </PickerOptionContent>
            <PickerOptionCheck
              selected={branchTarget.kind === 'new-worktree'}
            />
          </PickerOption>
        )}

        <>
          {activeTab === 'new' && (
            <>
              {filteredWorktrees.length === 0 && (
                <PickerState data-testid="home-branch-picker-empty">
                  No matching worktrees
                </PickerState>
              )}
              {filteredWorktrees.length > 0 && (
                <PickerSection>
                  <PickerSectionLabel>Existing worktrees</PickerSectionLabel>
                  {filteredWorktrees.map((worktree) => {
                    const isSelected =
                      branchTarget.kind === 'worktree' &&
                      branchTarget.worktreeId === worktree.uuid;
                    const key = `worktree:${worktree.uuid}`;
                    return (
                      <PickerOption
                        key={worktree.uuid}
                        role="option"
                        id={`home-branch-picker-option-${key}`}
                        aria-selected={isSelected}
                        tabIndex={-1}
                        onClick={() =>
                          commitTarget({
                            kind: 'worktree',
                            worktreeId: worktree.uuid,
                          })
                        }
                        onMouseEnter={() => setActiveKey(key)}
                        data-option-key={key}
                        data-testid={`home-branch-picker-worktree-${worktree.uuid}`}
                        active={activeKey === key}
                        selected={isSelected}
                      >
                        <PickerOptionLeading>
                          <WorktreeIcon />
                        </PickerOptionLeading>
                        <PickerOptionContent>
                          <PickerOptionLabel>
                            <span className={POSTHOG_REPLAY_MASK_CLASS}>
                              {worktree.branchName}
                            </span>
                          </PickerOptionLabel>
                        </PickerOptionContent>
                        <PickerOptionCheck selected={isSelected} />
                      </PickerOption>
                    );
                  })}
                </PickerSection>
              )}
            </>
          )}

          {activeTab === 'prs' && (
            <>
              {!repoPath && (
                <PickerState data-testid="home-branch-picker-pr-error">
                  This project has no repository to list pull requests.
                </PickerState>
              )}
              {repoPath &&
                prState?.status === 'error' &&
                !prConnectRowVisible && (
                  <PickerState data-testid="home-branch-picker-pr-error">
                    {prState.message}
                  </PickerState>
                )}
              {prConnectRowVisible && (
                <>
                  <PickerState>
                    Connect GitHub to see pull requests.
                  </PickerState>
                  <PickerOption
                    role="option"
                    id="home-branch-picker-option-pr-connect"
                    aria-selected={false}
                    tabIndex={-1}
                    onClick={openGitHubConnectSettings}
                    onMouseEnter={() => setActiveKey('pr-connect')}
                    data-option-key="pr-connect"
                    data-testid="home-branch-picker-pr-connect"
                    active={activeKey === 'pr-connect'}
                    tone="accent"
                  >
                    <PickerOptionLeading>
                      <GitHubIcon />
                    </PickerOptionLeading>
                    <PickerOptionContent>
                      <PickerOptionLabel>Connect GitHub</PickerOptionLabel>
                    </PickerOptionContent>
                    <PickerOptionCheck selected={false} />
                  </PickerOption>
                </>
              )}
              {repoPath && (!prState || prState.status === 'loading') && (
                <PickerState data-testid="home-branch-picker-pr-loading">
                  Loading pull requests…
                </PickerState>
              )}
              {repoPath && prState?.status === 'loaded' && (
                <>
                  {filteredPrs.map(renderPullRequestOption)}
                  {prSearchView.status === 'searching' && (
                    <PickerState data-testid="home-branch-picker-pr-search-loading">
                      Searching GitHub…
                    </PickerState>
                  )}
                  {prSearchView.status === 'error' && (
                    <PickerState data-testid="home-branch-picker-pr-search-error">
                      {prSearchView.message}
                    </PickerState>
                  )}
                  {prSearchResults.length > 0 && (
                    <PickerSection data-testid="home-branch-picker-pr-search-results">
                      <PickerSectionLabel>From GitHub</PickerSectionLabel>
                      {prSearchResults.map(renderPullRequestOption)}
                    </PickerSection>
                  )}
                  {prSearchView.status === 'loaded' &&
                    prSearchResults.length === 0 && (
                      <PickerState data-testid="home-branch-picker-pr-empty">
                        No matching open pull requests
                      </PickerState>
                    )}
                  {prSearchView.status === 'idle' &&
                    filteredPrs.length === 0 &&
                    !showPrResolveRow && (
                      <PickerState data-testid="home-branch-picker-pr-empty">
                        No open pull requests
                      </PickerState>
                    )}
                </>
              )}
              {addWorkspaceOfferVisible && noWorkspaceMatch && (
                <PickerOption
                  role="option"
                  id="home-branch-picker-option-pr-add-workspace"
                  aria-selected={false}
                  tabIndex={-1}
                  onClick={handleOfferAddWorkspace}
                  onMouseEnter={() => setActiveKey('pr-add-workspace')}
                  data-option-key="pr-add-workspace"
                  data-testid="home-branch-picker-pr-add-workspace"
                  active={activeKey === 'pr-add-workspace'}
                >
                  <PickerOptionLeading>
                    <GitHubIcon />
                  </PickerOptionLeading>
                  <PickerOptionContent>
                    <PickerOptionLabel>
                      Add {noWorkspaceMatch.owner}/{noWorkspaceMatch.repo} as a
                      project…
                    </PickerOptionLabel>
                  </PickerOptionContent>
                  <PickerOptionCheck selected={false} />
                </PickerOption>
              )}
              {prResolveRowVisible && (
                <PickerOption
                  role="option"
                  id="home-branch-picker-option-pr-resolve"
                  aria-selected={false}
                  tabIndex={-1}
                  disabled={prResolving}
                  onClick={() => void handleResolvePr()}
                  onMouseEnter={() => setActiveKey('pr-resolve')}
                  data-option-key="pr-resolve"
                  data-testid="home-branch-picker-pr-resolve"
                  active={activeKey === 'pr-resolve'}
                >
                  <PickerOptionLeading>
                    <GitHubIcon />
                  </PickerOptionLeading>
                  <PickerOptionContent>
                    <PickerOptionLabel>
                      {prResolving
                        ? 'Resolving…'
                        : `Resolve PR ${search.trim()}…`}
                    </PickerOptionLabel>
                  </PickerOptionContent>
                  <PickerOptionCheck selected={false} />
                </PickerOption>
              )}
              {(prState?.status === 'loaded' || prState?.status === 'error') &&
                prResolveError && (
                  <PickerState data-testid="home-branch-picker-pr-resolve-error">
                    {prResolveError}
                  </PickerState>
                )}
            </>
          )}

          {activeTab === 'branches' && (
            <>
              {otherBranches.length === 0 && (
                <PickerState data-testid="home-branch-picker-branches-empty">
                  No matching branches
                </PickerState>
              )}
              {otherBranches.map((branch) => {
                const isSelected =
                  branchTarget.kind === 'branch' &&
                  branchTarget.branchName === branch.name;
                const provenance = getBranchProvenanceBadge(branch);
                const key = `branch:${branch.isRemote ? 'remote' : 'local'}:${branch.name}`;
                return (
                  <PickerOption
                    key={`${branch.isRemote ? 'remote' : 'local'}-${branch.name}`}
                    role="option"
                    id={`home-branch-picker-option-${key}`}
                    aria-selected={isSelected}
                    tabIndex={-1}
                    onClick={() =>
                      commitTarget({
                        kind: 'branch',
                        branchName: branch.name,
                        isRemote: branch.isRemote,
                      })
                    }
                    onMouseEnter={() => setActiveKey(key)}
                    data-option-key={key}
                    data-testid={`home-branch-picker-branch-${branch.name}`}
                    active={activeKey === key}
                    selected={isSelected}
                  >
                    <PickerOptionLeading>
                      <BranchIcon size="md" />
                    </PickerOptionLeading>
                    <PickerOptionContent>
                      <PickerOptionLabel>{branch.name}</PickerOptionLabel>
                    </PickerOptionContent>
                    {isSelected ? (
                      <PickerOptionCheck selected />
                    ) : (
                      provenance && (
                        <PickerOptionTrailing
                          aria-label={
                            provenance === 'local'
                              ? LOCAL_BRANCH_TOOLTIP
                              : REMOTE_BRANCH_TOOLTIP
                          }
                          interactive
                        >
                          <Tooltip
                            label={
                              provenance === 'local'
                                ? LOCAL_BRANCH_TOOLTIP
                                : REMOTE_BRANCH_TOOLTIP
                            }
                            placement="right"
                            tone="inverse"
                          >
                            <span
                              className="inline-flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:!h-4 [&>svg]:!w-4"
                              data-testid={
                                provenance === 'local'
                                  ? `home-branch-picker-local-badge-${branch.name}`
                                  : `home-branch-picker-remote-badge-${branch.name}`
                              }
                            >
                              {provenance === 'local' ? (
                                <MacbookIcon />
                              ) : (
                                <GlobeIcon />
                              )}
                            </span>
                          </Tooltip>
                        </PickerOptionTrailing>
                      )
                    )}
                  </PickerOption>
                );
              })}
            </>
          )}

          {activeTab === 'issues' && (
            <>
              {!issuesSearchable && (
                <>
                  <PickerState>
                    {issueTrackers.needsConnection
                      ? issueCopy.connectReason
                      : issueCopy.requiresKey}
                  </PickerState>
                  {issueConnectOptions.map(({ key, provider, onSelect }) => (
                    <PickerOption
                      key={key}
                      role="option"
                      id={`home-branch-picker-option-${key}`}
                      aria-selected={false}
                      tabIndex={-1}
                      onClick={onSelect}
                      onMouseEnter={() => setActiveKey(key)}
                      data-option-key={key}
                      data-testid={`home-branch-picker-${key}`}
                      active={activeKey === key}
                      tone="accent"
                    >
                      <PickerOptionLeading>
                        <IssueTrackerIcon providerId={provider.id} size="md" />
                      </PickerOptionLeading>
                      <PickerOptionContent>
                        <PickerOptionLabel>
                          {`Connect ${provider.label}`}
                        </PickerOptionLabel>
                      </PickerOptionContent>
                      <PickerOptionCheck selected={false} />
                    </PickerOption>
                  ))}
                </>
              )}
              {issuesSearchable && issueSearching && (
                <PickerState data-testid="home-branch-picker-issue-loading">
                  {issueCopy.searching}…
                </PickerState>
              )}
              {issuesSearchable &&
                !issueSearching &&
                search.trim().length === 0 && (
                  <PickerState>{issueCopy.searchPlaceholder}</PickerState>
                )}
              {issuesSearchable &&
                !issueSearching &&
                search.trim().length > 0 &&
                issueResults.length === 0 && (
                  <PickerState data-testid="home-branch-picker-issue-empty">
                    {issueFailure ?? issueCopy.noMatches}
                  </PickerState>
                )}
              {issuesSearchable &&
                !issueSearching &&
                issueResults.length > 0 &&
                issueFailure !== null && (
                  <PickerState data-testid="home-branch-picker-issue-unanswered">
                    {issueFailure}
                  </PickerState>
                )}
              {issuesSearchable &&
                issueResults.map((issue) => {
                  const isSelected =
                    branchTarget.kind === 'issue' &&
                    branchTarget.providerId === issue.providerId &&
                    branchTarget.identifier === issue.identifier &&
                    branchTarget.branchName === issue.branchName;
                  const key = issueOptionKey(issue);
                  return (
                    <PickerOption
                      key={`${issue.providerId}:${issue.id}`}
                      role="option"
                      id={`home-branch-picker-option-${key}`}
                      aria-selected={isSelected}
                      tabIndex={-1}
                      onClick={() => commitIssue(issue)}
                      onMouseEnter={() => setActiveKey(key)}
                      data-option-key={key}
                      data-testid={`home-branch-picker-issue-${issue.identifier}`}
                      active={activeKey === key}
                      selected={isSelected}
                    >
                      <PickerOptionLeading>
                        <IssueTrackerIcon
                          providerId={issue.providerId}
                          size="md"
                        />
                      </PickerOptionLeading>
                      <PickerOptionContent>
                        <PickerOptionLabel>
                          <WordBoundaryTruncatedText
                            text={issue.title}
                            hoverTitle
                            data-testid="home-branch-picker-issue-title"
                            className="block"
                          />
                        </PickerOptionLabel>
                        <PickerOptionDescription>
                          {issue.identifier}
                        </PickerOptionDescription>
                      </PickerOptionContent>
                      <PickerOptionCheck selected={isSelected} />
                    </PickerOption>
                  );
                })}
            </>
          )}
        </>
      </PickerList>
    </Picker>
  );

  if (worktreeHost) return menu;

  return (
    <div data-testid="home-branch-picker" className="relative">
      <PickerTrigger
        ref={buttonRef}
        onClick={() => setIsOpen(!isOpen)}
        data-testid="home-branch-picker-button"
        aria-label={
          selectionNeedsCommit
            ? `${triggerLabel}. ${SOURCE_NO_COMMITS_HINT}`
            : triggerLabel
        }
        data-source-no-commits={selectionNeedsCommit || undefined}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? 'home-branch-picker-menu' : undefined}
        variant="capsule"
        className="max-w-52"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            data-testid="home-branch-picker-source-icons"
            data-icon={
              branchTarget.kind === 'issue'
                ? branchTarget.providerId
                : triggerIconKind
            }
            className="flex items-center justify-center fg-tertiary"
            aria-hidden="true"
          >
            {triggerIconKind === 'pr' ? (
              <GitPullRequestIcon size="sm" />
            ) : branchTarget.kind === 'issue' ? (
              <IssueTrackerIcon
                providerId={branchTarget.providerId}
                size="md"
              />
            ) : triggerIconKind === 'worktree' ? (
              <WorktreeIcon size="sm" />
            ) : (
              <BranchIcon size="sm" />
            )}
          </span>
          <span
            className={`${POSTHOG_REPLAY_MASK_CLASS} min-w-0 flex-1 truncate fg-primary`}
          >
            {triggerLabel}
          </span>
        </span>
        <PickerTriggerChevron open={isOpen} />
      </PickerTrigger>

      {menu}
    </div>
  );
}
