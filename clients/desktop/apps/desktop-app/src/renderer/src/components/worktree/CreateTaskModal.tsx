import { TextLink, DialogActionFooter } from '@canopy/ui-shared/components';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useIssueTrackerAvailability } from '@/hooks/useIssueTrackerAvailability';
import { useContextScopedWorkspaces } from '@/hooks/useContextScopedWorkspaces';
import { useWorkspaceContextReset } from '@/hooks/useWorkspaceContextReset';
import { DialogModal } from '../shared/DialogModal';
import { LoadingSpinner } from '../shared/loading';
import type {
  BranchEntry,
  ResolvePullRequestResponse,
} from '@canopy/desktop-shared/types';
import {
  buildIssueTaskText,
  issueTrackerProvider,
  issueTrackerSearchFailureMessage,
  type IssueTrackerIssueLink,
  type IssueTrackerIssueSummary,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import {
  issueTrackerCopy,
  type IssueTrackerCopy,
} from '@canopy/ui-app/issue-trackers';
import { IssueTrackerIcon } from '@canopy/ui-shared/icons';
import { parsePullRequestReference } from '@canopy/protocol/portable-tasks/pull-request-reference';
import type { CreateFromMode } from '@canopy/desktop-shared/lib/create-from-reference';
import {
  createOptionsForBranch,
  createOptionsForIssue,
  createOptionsForPr,
  isWorkspaceEligibleForCreateFrom,
  replaceGeneratedTaskText,
  resolveCreateFromReferenceInput,
  type CreateFromOptions,
} from '@/lib/createFromSource';
import {
  collapseBranchDuplicates,
  filterBranchesBySearch,
  getBranchProvenanceBadge,
  type BranchOption,
} from './branch-options';
import { ChatIcon, PipelineIcon, PlanModeIcon } from '@canopy/ui-shared/icons';
import {
  Stack,
  Button,
  DelayedLoadingPlaceholder,
  FormField,
  ListRow,
  Notice,
  SearchField,
  SegmentedControl,
  type SegmentedControlOption,
  Skeleton,
  Surface,
  TextArea,
  TextInput,
  WordBoundaryTruncatedText,
} from '@canopy/ui-shared/components';
import { WorkspaceDropdown } from '../shared/WorkspaceDropdown';
import {
  heldIssueTrackerLink,
  isLinkIntoTrackers,
  issueTrackerProviderOfLink,
  issueTrackerSettingsLocations,
  searchProjectIssueTrackers,
} from '@/lib/issueTrackers';
import {
  doesProjectAcceptIssue,
  useIsProjectIssueTrackerPending,
} from '@/lib/projectIssueTracker';
import { useOfferedIssueTrackers } from '@/lib/offeredIssueTrackers';
import { loadOrganizationIssueTrackers } from '@/stores/organizationIssueTrackerStore';

interface CreateTaskModalProps {
  initialWorkspaceId?: string;
  onClose: () => void;
  onChooseChat: (
    workspaceId: string,
    taskText: string,
    createOptions?: CreateFromOptions,
  ) => void;
  onChoosePlan: (
    workspaceId: string,
    taskText: string,
    createOptions?: CreateFromOptions,
  ) => void;
  onChoosePipeline: (
    workspaceId: string,
    taskText: string,
    createOptions?: CreateFromOptions,
  ) => void;
}

const SEARCH_DEBOUNCE_MS = 300;

interface IssueTrackerPresentation {
  providers: readonly IssueTrackerProviderDescriptor[];
  copy: IssueTrackerCopy;
  testId: string;
  heading: string;
  searchTarget: string;
  referenceNoun: string;
  settingsLocation: string;
}

function issueTrackerPresentation(
  connected: readonly IssueTrackerProviderDescriptor[],
  offered: readonly IssueTrackerProviderDescriptor[],
): IssueTrackerPresentation {
  const providers = connected.length > 0 ? connected : offered;
  const [only] = providers;
  const single = providers.length === 1 && only !== undefined;
  return {
    providers,
    copy: issueTrackerCopy(providers),
    testId: single ? only.id : 'issue',
    heading: single ? `${only.label} ${only.ticketNoun}` : 'Issue',
    searchTarget: single ? only.label : 'issues',
    referenceNoun: single ? only.label : 'issue',
    settingsLocation: issueTrackerSettingsLocations(providers),
  };
}

function issueTrackerKeyPrompt(issues: IssueTrackerPresentation): string {
  return `${issues.copy.requiresKey} Add one in ${issues.settingsLocation}.`;
}

interface CreateFromControlProps {
  mode: CreateFromMode;
  issueAvailable: boolean;
  issues: IssueTrackerPresentation;
  onChange: (mode: CreateFromMode) => void;
}

function CreateFromControl({
  mode,
  issueAvailable,
  issues,
  onChange,
}: CreateFromControlProps): JSX.Element {
  const options: readonly SegmentedControlOption<CreateFromMode>[] = [
    { value: 'new', label: 'New', dataTestId: 'create-task-mode-new' },
    { value: 'branch', label: 'Branch', dataTestId: 'create-task-mode-branch' },
    { value: 'pr', label: 'PR', dataTestId: 'create-task-mode-pr' },
    {
      value: 'issue',
      label: issues.copy.rowLabel,
      dataTestId: `create-task-mode-${issues.testId}`,
      unavailable: !issueAvailable,
      tooltip: issueAvailable ? undefined : issueTrackerKeyPrompt(issues),
    },
  ];

  return (
    <div className="flex flex-col items-start gap-1.5">
      <span className="block text-xs fg-secondary">Create from</span>
      <SegmentedControl<CreateFromMode>
        label="Create from"
        value={mode}
        options={options}
        onChange={onChange}
        width="content"
      />
    </div>
  );
}

interface IssueCardProps {
  ticket: IssueTrackerIssueSummary;
  onClear: () => void;
}

function IssueCard({ ticket, onClear }: IssueCardProps): JSX.Element {
  const description = ticket.description?.trim() ?? '';
  return (
    <Surface variant="sunken" corner="8" padding="compact">
      <div className="flex items-start gap-2">
        <Stack gap="inline" className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Badge>
              <span className="font-mono">{ticket.identifier}</span>
            </Badge>
            <span className="min-w-0 flex-1 text-s font-medium fg-primary">
              <WordBoundaryTruncatedText
                text={ticket.title}
                hoverTitle
                className="block"
              />
            </span>
          </div>
          {description.length > 0 && (
            <p className="line-clamp-6 whitespace-pre-wrap text-xs fg-secondary">
              {description}
            </p>
          )}
          <TextLink
            href={ticket.url}
            target="_blank"
            rel="noopener noreferrer"
            size="xs"
            className="inline-block break-all"
          >
            {ticket.url}
          </TextLink>
        </Stack>
        <Button size="compact" onClick={onClear}>
          Change{' '}
          {issueTrackerProvider(ticket.providerId)?.ticketNoun ?? 'issue'}
        </Button>
      </div>
    </Surface>
  );
}

interface IssueSearchProps {
  issues: IssueTrackerPresentation;
  query: string;
  onQueryChange: (value: string) => void;
  showResults: boolean;
  results: IssueTrackerIssueSummary[];
  searching: boolean;
  error: InlineFailure | null;
  onRetry: () => void;
  onSelect: (ticket: IssueTrackerIssueSummary) => void;
}

function IssueSearch({
  issues,
  query,
  onQueryChange,
  showResults,
  results,
  searching,
  error,
  onRetry,
  onSelect,
}: IssueSearchProps): JSX.Element {
  const showProvider = issues.providers.length > 1;
  const trimmedQuery = query.trim();
  let dropdownContent: JSX.Element | null = null;
  if (showResults && trimmedQuery.length > 0) {
    if (searching) {
      dropdownContent = (
        <div
          className="flex items-center justify-center px-3 py-3 fg-secondary"
          data-testid={`create-task-${issues.testId}-searching`}
        >
          <LoadingSpinner />
        </div>
      );
    } else if (results.length === 0) {
      dropdownContent = error ? null : (
        <p className="px-3 py-2 text-xs fg-secondary">
          {issues.copy.noMatches}
        </p>
      );
    } else {
      dropdownContent = (
        <ul className="p-1">
          {results.map((ticket) => {
            const description = ticket.description?.trim() ?? '';
            return (
              <li key={`${ticket.providerId}:${ticket.id}`}>
                <ListRow
                  onClick={() => onSelect(ticket)}
                  data-testid={`create-task-${issues.testId}-result-${ticket.id}`}
                  description={description.length > 0 ? description : undefined}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {showProvider && (
                      <IssueTrackerIcon
                        providerId={ticket.providerId}
                        size={14}
                        className="shrink-0"
                      />
                    )}
                    <span className="shrink-0 font-mono text-xs fg-secondary">
                      {ticket.identifier}
                    </span>
                    <WordBoundaryTruncatedText
                      text={ticket.title}
                      hoverTitle
                      className="block min-w-0 flex-1"
                    />
                  </span>
                </ListRow>
              </li>
            );
          })}
        </ul>
      );
    }
  }

  return (
    <Stack gap="inline">
      <SearchField
        value={query}
        onValueChange={onQueryChange}
        aria-label={`Search ${issues.searchTarget}`}
        placeholder={issues.copy.searchPlaceholder}
        data-testid={`create-task-${issues.testId}-search`}
      />
      {dropdownContent && (
        <Surface variant="sunken" corner="8" className="overflow-hidden">
          <div className="max-h-64 overflow-y-auto">{dropdownContent}</div>
        </Surface>
      )}
      {showResults && trimmedQuery.length > 0 && !searching && (
        <DesktopErrorBanner
          errorSource={`create-task-${issues.testId}-search-error`}
          className=""
          error={error?.error}
          details={error?.details}
          onRetry={onRetry}
          testId={`create-task-${issues.testId}-search-error`}
        />
      )}
    </Stack>
  );
}

interface BranchResultsProps {
  loading: boolean;
  error: InlineFailure | null;
  onRetry: () => void;
  options: BranchOption[];
  onSelect: (name: string) => void;
}

const SAMPLE_BRANCH_OPTIONS: BranchOption[] = [
  {
    name: 'main',
    isRemote: false,
    isCurrent: true,
    isUsedByWorktree: false,
    hasLocalRef: true,
    hasRemoteRef: true,
  },
  {
    name: 'fix/checkout-retry',
    isRemote: false,
    isCurrent: false,
    isUsedByWorktree: false,
    hasLocalRef: true,
    hasRemoteRef: true,
  },
  {
    name: 'feature/release-notes',
    isRemote: false,
    isCurrent: false,
    isUsedByWorktree: false,
    hasLocalRef: true,
    hasRemoteRef: true,
  },
];

const noop = (): void => undefined;

function BranchResultList({
  options,
  onSelect,
}: Pick<BranchResultsProps, 'options' | 'onSelect'>): JSX.Element {
  return (
    <Surface variant="sunken" corner="8" className="overflow-hidden">
      <ul className="max-h-64 overflow-y-auto p-1">
        {options.map((option) => {
          const badge = getBranchProvenanceBadge(option);
          return (
            <li key={option.name}>
              <ListRow
                onClick={() => onSelect(option.name)}
                data-testid={`create-from-branch-result-${option.name}`}
                trailing={badge || undefined}
              >
                <span className="font-mono">{option.name}</span>
              </ListRow>
            </li>
          );
        })}
      </ul>
    </Surface>
  );
}

function BranchResults({
  loading,
  error,
  onRetry,
  options,
  onSelect,
}: BranchResultsProps): JSX.Element {
  if (loading) {
    return (
      <DelayedLoadingPlaceholder slowNote="Still loading branches…">
        <Skeleton
          loading
          label="Loading branches"
          testId="create-from-branch-loading"
        >
          <BranchResultList options={SAMPLE_BRANCH_OPTIONS} onSelect={noop} />
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  }
  if (error) {
    return (
      <DesktopErrorBanner
        errorSource="create-from-branch-error"
        className=""
        error={error.error}
        details={error.details}
        onRetry={onRetry}
        testId="create-from-branch-error"
      />
    );
  }
  if (options.length === 0) {
    return (
      <Surface variant="sunken" corner="8">
        <p className="px-3 py-2 text-xs fg-secondary">No matching branches</p>
      </Surface>
    );
  }
  return <BranchResultList options={options} onSelect={onSelect} />;
}

interface PrPreviewProps {
  resolving: boolean;
  error: InlineFailure | null;
  pr: ResolvePullRequestResponse | null;
}

function PrPreview({
  resolving,
  error,
  pr,
}: PrPreviewProps): JSX.Element | null {
  if (resolving) {
    return (
      <Surface variant="sunken" corner="8">
        <div className="flex items-center justify-center px-3 py-3 fg-secondary">
          <LoadingSpinner />
        </div>
      </Surface>
    );
  }
  if (error) {
    return (
      <DesktopErrorBanner
        errorSource="create-from-pr-error"
        className=""
        error={error.error}
        details={error.details}
        testId="create-from-pr-error"
      />
    );
  }
  if (!pr) {
    return null;
  }
  return (
    <Surface
      data-testid="create-from-pr-card"
      variant="sunken"
      corner="8"
      gap="inline"
      padding="compact"
    >
      <div className="flex items-center gap-2">
        <Badge>
          <span className="font-mono">#{pr.number}</span>
        </Badge>
        <span className="min-w-0 flex-1 truncate text-s font-medium fg-primary">
          {pr.title}
        </span>
      </div>
      <p className="text-xs fg-secondary">
        Checks out <span className="font-mono">{pr.headRefName}</span> (into{' '}
        <span className="font-mono">{pr.baseRefName}</span>)
      </p>
    </Surface>
  );
}

export function CreateTaskModal({
  initialWorkspaceId,
  onClose,
  onChooseChat,
  onChoosePlan,
  onChoosePipeline,
}: CreateTaskModalProps): JSX.Element {
  const { workspaces: projects } = useContextScopedWorkspaces();

  const eligibleWorkspaces = useMemo(
    () =>
      [...projects]
        .filter(isWorkspaceEligibleForCreateFrom)
        .sort((a, b) => a.order - b.order),
    [projects],
  );

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
    () => initialWorkspaceId ?? eligibleWorkspaces[0]?.id ?? '',
  );
  const [taskText, setTaskText] = useState('');
  const [mode, setMode] = useState<CreateFromMode>('new');
  const [referenceQuery, setReferenceQuery] = useState('');
  const [selectedTicket, setSelectedTicket] =
    useState<IssueTrackerIssueSummary | null>(null);
  const [searchResults, setSearchResults] = useState<
    IssueTrackerIssueSummary[]
  >([]);
  const [pastedIssueLink, setPastedIssueLink] =
    useState<IssueTrackerIssueLink | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<InlineFailure | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [branchTargetsAttempt, setBranchTargetsAttempt] = useState(0);
  const [branchTargetsError, setBranchTargetsError] =
    useState<InlineFailure | null>(null);
  const [branchTargets, setBranchTargets] = useState<BranchEntry[]>([]);
  const [branchTargetsLoading, setBranchTargetsLoading] = useState(false);
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null);
  const [resolvedPr, setResolvedPr] =
    useState<ResolvePullRequestResponse | null>(null);
  const [prResolving, setPrResolving] = useState(false);
  const [prError, setPrError] = useState<InlineFailure | null>(null);
  const [contextChanged, setContextChanged] = useState(false);
  const lastGeneratedTaskTextRef = useRef('');
  const latestWorkspaceIdRef = useRef(selectedWorkspaceId);
  latestWorkspaceIdRef.current = selectedWorkspaceId;
  const latestTicketRef = useRef(selectedTicket);
  latestTicketRef.current = selectedTicket;

  const issueTrackers = useIssueTrackerAvailability(
    selectedWorkspaceId || null,
  );
  const issueAvailable = issueTrackers.available;
  const trackerCount = issueTrackers.providers.length;
  const needsConnection = issueTrackers.needsConnection !== null;
  const offeredTrackers = useOfferedIssueTrackers();
  const issues = useMemo(
    () =>
      issueTrackerPresentation(
        issueTrackers.needsConnection === null
          ? issueTrackers.connected
          : [issueTrackers.needsConnection],
        offeredTrackers,
      ),
    [issueTrackers.connected, issueTrackers.needsConnection, offeredTrackers],
  );
  const { searchTarget } = issues;
  const linkedProviderId = issueTrackerProviderOfLink(
    pastedIssueLink,
    referenceQuery.trim(),
  );
  const canSearchIssues =
    !needsConnection ||
    issueTrackers.openable.some((tracker) => tracker.id === linkedProviderId);

  const hasNoIssueSource =
    issueTrackers.loaded &&
    !needsConnection &&
    issueTrackers.openable.length === 0 &&
    !issueTrackers.providers.some((entry) => entry.statusPending);
  useEffect(() => {
    if (mode === 'issue' && hasNoIssueSource && !selectedTicket) setMode('new');
  }, [mode, hasNoIssueSource, selectedTicket]);

  useWorkspaceContextReset((): void => {
    setSelectedWorkspaceId('');
    setTaskText('');
    setMode('new');
    setReferenceQuery('');
    setPastedIssueLink(null);
    setSelectedTicket(null);
    setSearchResults([]);
    setSelectedBranch(null);
    setResolvedPr(null);
    setPrError(null);
    setContextChanged(true);
  });

  useEffect(() => {
    if (
      selectedWorkspaceId &&
      !eligibleWorkspaces.some((w) => w.id === selectedWorkspaceId)
    ) {
      setSelectedWorkspaceId(eligibleWorkspaces[0]?.id ?? '');
    } else if (!selectedWorkspaceId && eligibleWorkspaces.length > 0) {
      setSelectedWorkspaceId(eligibleWorkspaces[0].id);
    }
  }, [eligibleWorkspaces, selectedWorkspaceId]);

  const searchSeqRef = useRef(0);
  useEffect(() => {
    if (mode !== 'issue') return;
    const trimmed = referenceQuery.trim();
    setSearchError(null);
    if (trimmed.length === 0 || !canSearchIssues) {
      searchSeqRef.current += 1;
      setSearching(false);
      setSearchResults([]);
      return;
    }

    const seq = ++searchSeqRef.current;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async (): Promise<void> => {
        let results: IssueTrackerIssueSummary[] = [];
        let failure: InlineFailure | null = null;
        try {
          const response = await searchProjectIssueTrackers(trimmed, {
            projectId: selectedWorkspaceId,
            providerId: linkedProviderId,
            trackerCount,
          });
          results = response.issues;
          const [firstFailure] = response.failures;
          if (firstFailure)
            failure = { error: issueTrackerSearchFailureMessage(firstFailure) };
        } catch (error) {
          const appError = toAppError(resolveClientAppError(error));
          if (appError)
            failure = inlineFailure(
              appError,
              `Couldn't search ${searchTarget}.`,
            );
        }
        if (searchSeqRef.current !== seq) {
          return;
        }
        setSearchResults(results);
        setSearchError(failure);
        setSearching(false);
      })();
    }, SEARCH_DEBOUNCE_MS);

    return (): void => {
      searchSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [
    mode,
    canSearchIssues,
    referenceQuery,
    searchAttempt,
    selectedWorkspaceId,
    searchTarget,
    linkedProviderId,
    trackerCount,
  ]);

  useEffect(() => {
    setSelectedBranch(null);
    setResolvedPr(null);
    setPrError(null);
    setBranchTargetsError(null);
    if (!selectedWorkspaceId) {
      setBranchTargets([]);
      setBranchTargetsLoading(false);
      return;
    }
    let cancelled = false;
    setBranchTargetsLoading(true);
    window.api
      .homeListBranchTargets({ workspaceId: selectedWorkspaceId })
      .then((response) => {
        if (cancelled) return;
        setBranchTargets(response.supported ? response.branches : []);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setBranchTargets([]);
        const appError = toAppError(resolveClientAppError(error));
        if (appError)
          setBranchTargetsError(
            inlineFailure(appError, "Couldn't load branches."),
          );
      })
      .finally(() => {
        if (!cancelled) setBranchTargetsLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [selectedWorkspaceId, branchTargetsAttempt]);

  const prSeqRef = useRef(0);
  useEffect(() => {
    if (mode !== 'pr') return;
    const seq = ++prSeqRef.current;
    setResolvedPr(null);
    setPrError(null);
    const parsed = parsePullRequestReference(referenceQuery);
    if (!parsed) {
      setPrResolving(false);
      return;
    }
    const workspace = eligibleWorkspaces.find(
      (candidate) => candidate.id === selectedWorkspaceId,
    );
    const repoPath =
      workspace?.type === 'single-repo'
        ? workspace.repoPath
        : workspace?.type === 'multi-repo'
          ? (workspace.sourceRepoPath ?? null)
          : null;
    if (!repoPath) {
      setPrError({
        error:
          'This project has no repository to resolve a pull request against.',
      });
      setPrResolving(false);
      return;
    }
    setPrResolving(true);
    const timer = window.setTimeout(() => {
      void (async (): Promise<void> => {
        try {
          const pr = await window.api.resolvePullRequest({
            repoPath,
            reference: referenceQuery.trim(),
          });
          if (prSeqRef.current !== seq) return;
          setResolvedPr(pr);
          setPrResolving(false);
          const previousGeneratedTaskText = lastGeneratedTaskTextRef.current;
          setTaskText((current) =>
            replaceGeneratedTaskText(
              current,
              previousGeneratedTaskText,
              pr.title,
            ),
          );
          lastGeneratedTaskTextRef.current = pr.title;
        } catch (error) {
          if (prSeqRef.current !== seq) return;
          setPrResolving(false);
          const appError = toAppError(resolveClientAppError(error));
          if (appError)
            setPrError(
              inlineFailure(appError, "Couldn't find that pull request."),
            );
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    return (): void => {
      prSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [mode, referenceQuery, selectedWorkspaceId, eligibleWorkspaces]);

  const handleModeChange = (next: CreateFromMode): void => {
    setMode(next);
  };

  const handleIssueQueryChange = (value: string): void => {
    setReferenceQuery(value);
    setPastedIssueLink((held) => heldIssueTrackerLink(held, value));
  };

  const fillGeneratedTaskText = (generated: string): void => {
    const previous = lastGeneratedTaskTextRef.current;
    setTaskText((current) =>
      replaceGeneratedTaskText(current, previous, generated),
    );
    lastGeneratedTaskTextRef.current = generated;
  };

  const handleWorkspaceChange = (workspaceId: string): void => {
    setSelectedWorkspaceId(workspaceId);
    if (workspaceId === selectedWorkspaceId) return;
    setPastedIssueLink(null);
    const workspace = eligibleWorkspaces.find(({ id }) => id === workspaceId);
    if (!workspace || !selectedTicket) return;
    const dropUnacceptedIssue = (): void => {
      if (doesProjectAcceptIssue(workspace, selectedTicket)) return;
      setSelectedTicket(null);
      fillGeneratedTaskText('');
    };
    dropUnacceptedIssue();
    void loadOrganizationIssueTrackers([workspace]).then(() => {
      if (
        latestWorkspaceIdRef.current === workspaceId &&
        latestTicketRef.current === selectedTicket
      )
        dropUnacceptedIssue();
    });
  };

  const handleReferenceQueryChange = (value: string): void => {
    const acceptsIssue =
      issueAvailable || isLinkIntoTrackers(value, issueTrackers.openable);
    const { detected, referenceQuery: nextReferenceQuery } =
      resolveCreateFromReferenceInput(value, acceptsIssue);
    setReferenceQuery(nextReferenceQuery);
    setPastedIssueLink((held) => heldIssueTrackerLink(held, value));
    if (!detected) {
      return;
    }
    if (detected.mode === 'issue' && acceptsIssue) {
      setMode('issue');
      return;
    }
    if (detected.mode !== 'issue' && detected.mode !== mode) {
      setMode(detected.mode);
    }
  };

  const branchOptions = useMemo(() => {
    const available = branchTargets.filter(
      (entry) => !entry.isUsedByWorktree && !entry.isCurrent,
    );
    return filterBranchesBySearch(
      collapseBranchDuplicates(available),
      referenceQuery,
    ).slice(0, 50);
  }, [branchTargets, referenceQuery]);

  const trimmedText = taskText.trim();

  const createOptions = useMemo((): CreateFromOptions | undefined => {
    if (mode === 'branch' && selectedBranch) {
      return createOptionsForBranch(selectedBranch);
    }
    if (mode === 'pr' && resolvedPr) {
      return createOptionsForPr(resolvedPr);
    }
    if (mode === 'issue' && selectedTicket) {
      return createOptionsForIssue(selectedTicket);
    }
    return undefined;
  }, [mode, selectedBranch, resolvedPr, selectedTicket]);

  const effectiveTaskText = useMemo(() => {
    if (mode === 'issue' && selectedTicket && trimmedText.length === 0) {
      return buildIssueTaskText(selectedTicket);
    }
    return trimmedText;
  }, [mode, selectedTicket, trimmedText]);

  const issueTrackerPending =
    useIsProjectIssueTrackerPending(selectedWorkspaceId);
  const canSubmit =
    Boolean(selectedWorkspaceId) &&
    (mode === 'new'
      ? trimmedText.length > 0
      : mode === 'branch'
        ? selectedBranch !== null
        : mode === 'pr'
          ? resolvedPr !== null
          : selectedTicket !== null && !issueTrackerPending);
  const canSubmitPipeline = canSubmit && effectiveTaskText.length > 0;

  const handleChat = (): void => {
    if (!canSubmit) return;
    onChooseChat(selectedWorkspaceId, effectiveTaskText, createOptions);
  };

  const handlePlan = (): void => {
    if (!canSubmit) return;
    onChoosePlan(selectedWorkspaceId, effectiveTaskText, createOptions);
  };

  const handlePipeline = (): void => {
    if (!canSubmitPipeline) return;
    onChoosePipeline(selectedWorkspaceId, effectiveTaskText, createOptions);
  };

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title="Create task"
      subtitle="Describe the task and choose how to start work"
      titleId="create-task-title"
      maxWidth="lg"
      dataTestId="create-task-modal"
    >
      <div className="flex flex-col flex-1 overflow-y-auto px-6 py-4 text-s gap-4 [&>*]:shrink-0">
        {eligibleWorkspaces.length === 0 ? (
          <Surface variant="dashed" padding="default">
            <div className="text-s fg-secondary">
              No eligible projects available. Add a single-repo project or
              attach a source repository to a multi-repo project to create a
              task.
            </div>
          </Surface>
        ) : (
          <>
            {contextChanged && (
              <Surface variant="outline" corner="8">
                <p
                  className="px-3 py-2 text-xs fg-secondary"
                  role="status"
                  data-testid="create-task-context-changed"
                >
                  The project and task draft were reset for the selected
                  context.
                </p>
              </Surface>
            )}
            <div className="flex flex-col gap-1.5">
              <span className="block text-xs fg-secondary">Project</span>
              <WorkspaceDropdown
                workspaces={eligibleWorkspaces}
                selectedWorkspaceId={selectedWorkspaceId}
                onSelect={handleWorkspaceChange}
                testIdPrefix="create-task-workspace"
              />
            </div>

            <CreateFromControl
              mode={mode}
              issueAvailable={issueAvailable || needsConnection}
              issues={issues}
              onChange={handleModeChange}
            />

            {mode !== 'new' && mode !== 'issue' && (
              <Stack gap="inline">
                <TextInput
                  type="text"
                  value={referenceQuery}
                  onChange={(event) =>
                    handleReferenceQueryChange(event.target.value)
                  }
                  placeholder={`Paste a branch, PR link/#, or ${issues.providers.length === 1 ? `${issues.referenceNoun} issue` : 'issue'}…`}
                  data-testid="create-from-reference-input"
                  aria-label={`Branch, PR, or ${issues.referenceNoun} reference`}
                />
                {mode === 'branch' &&
                  (selectedBranch ? (
                    <Surface
                      variant="sunken"
                      corner="8"
                      padding="compact"
                      data-testid="create-from-branch-selected"
                    >
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate font-mono text-s fg-primary">
                          {selectedBranch}
                        </span>
                        <Button
                          size="compact"
                          onClick={() => setSelectedBranch(null)}
                        >
                          Change branch
                        </Button>
                      </div>
                    </Surface>
                  ) : (
                    <BranchResults
                      loading={branchTargetsLoading}
                      error={branchTargetsError}
                      onRetry={() => setBranchTargetsAttempt((n) => n + 1)}
                      options={branchOptions}
                      onSelect={setSelectedBranch}
                    />
                  ))}
                {mode === 'pr' && (
                  <PrPreview
                    resolving={prResolving}
                    error={prError}
                    pr={resolvedPr}
                  />
                )}
              </Stack>
            )}

            {mode === 'issue' && (
              <div className="flex flex-col gap-1.5">
                <span className="block text-xs fg-secondary">
                  {issues.heading}
                </span>
                {selectedTicket ? (
                  <IssueCard
                    ticket={selectedTicket}
                    onClear={() => setSelectedTicket(null)}
                  />
                ) : (
                  <>
                    {needsConnection && (
                      <Notice
                        intent="neutral"
                        data-testid={`create-task-${issues.testId}-connect`}
                      >
                        {`${issues.copy.connectReason} You can connect it in ${issues.settingsLocation}.`}
                      </Notice>
                    )}
                    {(!needsConnection ||
                      issueTrackers.openable.length > 0) && (
                      <IssueSearch
                        issues={issues}
                        query={referenceQuery}
                        onQueryChange={handleIssueQueryChange}
                        showResults={canSearchIssues}
                        results={searchResults}
                        searching={searching}
                        error={searchError}
                        onRetry={() => setSearchAttempt((n) => n + 1)}
                        onSelect={(ticket) => {
                          setSelectedTicket(ticket);
                          fillGeneratedTaskText(buildIssueTaskText(ticket));
                        }}
                      />
                    )}
                  </>
                )}
              </div>
            )}

            <FormField
              label={
                mode === 'new'
                  ? 'Task description'
                  : 'Task description (optional)'
              }
              id="create-task-text"
            >
              <TextArea
                id="create-task-text"
                value={taskText}
                onChange={(event) => setTaskText(event.target.value)}
                placeholder="Describe the task in natural language…"
                rows={mode === 'new' ? 6 : 3}
                data-testid="create-task-text"
              />
            </FormField>
          </>
        )}
      </div>

      <DialogActionFooter center>
        <Button size="compact" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="compact"
          onClick={handlePipeline}
          disabled={!canSubmitPipeline}
          data-testid="create-task-pipeline-button"
        >
          <PipelineIcon size="sm" />
          Workflow
        </Button>
        <Button
          size="compact"
          onClick={handlePlan}
          disabled={!canSubmit}
          data-testid="create-task-plan-button"
        >
          <PlanModeIcon size="sm" />
          Plan
        </Button>
        <Button
          variant="primary"
          size="compact"
          onClick={handleChat}
          disabled={!canSubmit}
          data-testid="create-task-chat-button"
        >
          <ChatIcon size="sm" />
          Chat
        </Button>
      </DialogActionFooter>
    </DialogModal>
  );
}
