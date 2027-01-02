import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { CodeBlock } from '@canopy/ui-shared/components';
import { type BadgeTone } from '@canopy/ui-shared/primitives/Badge';
import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { PageTitlebar } from '../shared/PageTitlebar';
import { PageContent } from '../shared/PageContent';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import type {
  AgentAuditEntry,
  AgentAuditEventType,
  AgentAuditLinkTarget,
  AgentAuditHistoryRequest,
  AgentAuditStatus,
  AgentAuditTranscriptResponse,
  AgentTranscriptInjectedPrompt,
} from '@canopy/desktop-shared/types';
import { AGENT_AUDIT_EVENT_TYPES } from '@canopy/desktop-shared/types';
import {
  CHAT_LABEL,
  CHAT_UNIT_LABEL,
  WORKTREE_LABEL,
  WORKTREE_UNIT_LABEL,
} from '@canopy/protocol';
import {
  entriesToCsv,
  formatAuditCostLabel,
  formatRequestedSpeed,
} from './auditTrailCost';
import {
  AUDIT_TRAIL_PROVIDERS,
  auditEntryWorkspaceId,
  auditTrailProviderSelection,
  type AuditTrailProvider,
} from '@/lib/auditTrailFilters';
import { ModelProviderIcon } from '@canopy/ui-shared/components';
import { getModelCatalogProviderLabel } from '@canopy/ui-shared';
import { TranscriptViewer } from '@/components/chat/TranscriptViewer';
import { DialogModal } from '@/components/shared/DialogModal';
import { FindBar } from '@canopy/ui-shared/components/FindBar';
import { LoadingSpinner } from '@/components/shared/loading';
import {
  Stack,
  EmptyState,
  ErrorBanner,
  NoticeButton,
  TRY_AGAIN_LABEL,
  TRYING_AGAIN_LABEL,
  ErrorState,
  Heading,
  StatusLabel,
  Surface,
} from '@canopy/ui-shared/components';
import { useContentSearch } from '@/hooks/useContentSearch';
import { createDomSearchExecutor } from '@/lib/dom-search-highlight';
import { formatElapsed, getElapsedMs } from '@/lib/pipelineTiming';
import type { SearchExecutor } from '@/components/shared/search/search-types';
import {
  useChatStore,
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
} from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useObservabilityEntriesInterest } from '@/lib/chat-interest';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { brandText } from '@/lib/brand';
import { openTrackedPlan } from '@/lib/plans/open-tracked-plan';
import { useContextScopedWorkspaces } from '@/hooks/useContextScopedWorkspaces';
import { switchContextForWorkspace } from '@/lib/contextScope';
import { useWorkspaceContextReset } from '@/hooks/useWorkspaceContextReset';
import {
  Button,
  DelayedLoadingPlaceholder,
  LoadingIndicator,
  PageHeader,
  PageSearchControls,
  PageSearchField,
  PageSearchFilters,
  PageSearchRow,
  pageFilter,
  Badge,
  SegmentedControl,
  Skeleton,
} from '@canopy/ui-shared/components';
import { SAMPLE_AUDIT_ENTRIES } from './auditTrailSamples';
import {
  Download as AppCatalogDownload,
  ExternalIcon as AppCatalogExternalIcon,
} from '@canopy/ui-shared/icons/AppIcons';

function formatMetric(entry: AgentAuditEntry): string {
  const totalTokens = entry.tokens.input + entry.tokens.output;
  return `${totalTokens.toLocaleString()} tokens`;
}

const AUDIT_TRAIL_STATUSES: readonly AgentAuditStatus[] = [
  'running',
  'success',
  'failure',
  'cancelled',
  'interrupted',
];

function formatStatus(status: AgentAuditStatus): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'success':
      return 'Success';
    case 'failure':
      return 'Failure';
    case 'cancelled':
      return 'Cancelled';
    case 'interrupted':
      return 'Interrupted';
  }
}

function statusBadgeTone(status: AgentAuditStatus): BadgeTone {
  switch (status) {
    case 'running':
      return 'info';
    case 'success':
      return 'success';
    case 'failure':
      return 'danger';
    case 'cancelled':
      return 'warning';
    case 'interrupted':
      return 'warning';
  }
}

function displayLabelForEntry(entry: AgentAuditEntry): string {
  switch (entry.eventType) {
    case 'worktree_chat':
      return `${WORKTREE_LABEL} ${CHAT_UNIT_LABEL.toLowerCase()}`;
    case 'standalone_chat':
      return `${CHAT_LABEL} ${CHAT_UNIT_LABEL.toLowerCase()}`;
    case 'chat_summary':
      return `${CHAT_UNIT_LABEL} summary`;
    case 'app_advisor':
      return EVENT_TYPE_FILTER_LABELS.app_advisor;
    default:
      return entry.label;
  }
}

function openWorktreeChatOrArchive(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  const chatStore = useChatStore.getState();
  const tabs = chatStore.worktreeChats[`${projectId}/${worktreeId}`]?.tabs;
  if (tabs?.some((tab) => tab.id === chatId)) {
    chatStore.switchTab(chatId, { projectId, worktreeId });
    return;
  }
  requestAnimationFrame(() => {
    window.dispatchEvent(
      new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, {
        detail: { projectId, worktreeId, chatId },
      }),
    );
  });
}

async function openWorktreeChatLink(
  linkTarget: AgentAuditLinkTarget,
): Promise<void> {
  const { projectId, worktreeId, planId, chatId } = linkTarget;
  if (!projectId || !worktreeId) return;
  const chatStore = useChatStore.getState();
  useNavigationStore.getState().navigate('main');
  chatStore.selectWorktree(projectId, worktreeId);
  const tabsLoaded = await chatStore.ensureSelectedWorktreeTabsLoaded();
  if (planId) {
    await openTrackedPlan(
      { projectId, worktreeId, planId },
      { navigate: false, ...(chatId ? { origin: { chatTabId: chatId } } : {}) },
    );
  }
  if (tabsLoaded && chatId) {
    openWorktreeChatOrArchive(projectId, worktreeId, chatId);
  }
}

const EVENT_TYPE_FILTER_LABELS: Record<AgentAuditEventType, string> = {
  worktree_chat: `${WORKTREE_LABEL} ${CHAT_UNIT_LABEL.toLowerCase()}`,
  standalone_chat: `${CHAT_LABEL} ${CHAT_UNIT_LABEL.toLowerCase()}`,
  app_advisor: 'Bots',
  pipeline_editor: 'Workflow editor',
  pipeline_agent_turn: 'Workflow agent',
  pipeline_advisor: 'Workflow Advisor',
  pr_generation: 'PR generation',
  pr_split_planning: 'PR split planning',
  commit_message_generation: 'Commit message',
  branch_naming: 'Branch naming',
  cron_generation: 'Cron generation',
  automation_if_command_generation: 'Workflow condition',
  worktree_summary: `${WORKTREE_UNIT_LABEL} summary`,
  chat_summary: `${CHAT_UNIT_LABEL} summary`,
  chat_handoff_summary: `${CHAT_UNIT_LABEL} handoff summary`,
  archive_summary: 'Archive summary',
  worktree_plan_chat: `${WORKTREE_LABEL} plan ${CHAT_LABEL}`,
  worktree_plan_diagram: `${WORKTREE_LABEL} plan diagram`,
  code_review_annotations: 'Review annotations',
  code_review_diagram: 'Review diagram',
  local_memory_consolidation: 'Memory consolidation',
  local_memory_chat_profile: 'Chat history profile',
  skill_suggestion_scan: 'Skill suggestion scan',
  managed_delegation: 'Delegation',
};

function downloadCsv(csv: string, filename: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function formatInjectedPromptCondition(
  condition: AgentTranscriptInjectedPrompt['applicationCondition'],
): string {
  switch (condition) {
    case 'claude_system_prompt_append_each_turn':
      return 'Applied on each Claude turn';
    case 'codex_first_turn_without_session_id':
      return 'Applied on the first Codex turn without a resumed session';
    case 'helper_task_system_prompt':
      return 'Applied as helper task system instructions';
    case 'pipeline_step_system_prompt':
      return 'Applied as workflow step system instructions';
    case 'plan_mode_enabled':
      return 'Applied when Codex plan mode is enabled';
    case 'deferred_tools_reload_continuation':
      return 'Applied after deferred tools were enabled';
    case 'org_memory_enabled_for_turn':
      return 'Applied when organization memory is enabled for the turn';
    case 'local_memory_enabled_for_turn':
      return 'Applied when local memory is enabled for the turn';
    case 'local_memory_withheld_for_turn':
      return 'Local memory withheld for this internal sample';
  }
}

interface IdentifierRowProps {
  label: string;
  value?: string;
  testId?: string;
  monospace?: boolean;
}

function IdentifierRow({
  label,
  value,
  testId,
  monospace = true,
}: IdentifierRowProps): JSX.Element {
  if (!value) {
    return <></>;
  }

  return (
    <Stack gap="tight" data-testid={testId}>
      <p className="text-2xs fg-secondary">{label}</p>
      <p
        className={`text-xs fg-primary ${monospace ? 'break-all font-mono' : 'break-words'}`}
      >
        {value}
      </p>
    </Stack>
  );
}

function RequestedSpeedRow({ entry }: { entry: AgentAuditEntry }): JSX.Element {
  const speed = formatRequestedSpeed(entry);
  return (
    <IdentifierRow
      label="Speed"
      value={speed ? `${speed.requested} · ${speed.actual}` : undefined}
      testId="audit-transcript-requested-speed"
      monospace={false}
    />
  );
}

interface AuditDurationProps {
  entry: AgentAuditEntry;
  className?: string;
}

function AuditDuration({ entry, className }: AuditDurationProps): JSX.Element {
  const isRunning = entry.status === 'running' && !entry.completedAt;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) {
      return;
    }
    setNow(Date.now());
    const interval = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return (): void => {
      clearInterval(interval);
    };
  }, [isRunning]);

  const elapsedMs = getElapsedMs({
    startedAt: entry.startedAt,
    completedAt: entry.completedAt,
    nowMs: now,
    fallbackToNow: isRunning,
  });

  return (
    <span
      className={className}
      data-testid={`audit-duration-${entry.id}`}
      title="Duration"
    >
      {entry.startedAt ? formatElapsed(elapsedMs) : '—'}
    </span>
  );
}

interface AuditEntryCardProps {
  entry: AgentAuditEntry;
  onOpenTranscript: () => void;
  onInspect: () => void;
}

function AuditEntryCard({
  entry,
  onOpenTranscript,
  onInspect,
}: AuditEntryCardProps): JSX.Element {
  const costLabel = formatAuditCostLabel(entry);
  return (
    <Surface variant="subtle" data-testid={`audit-entry-${entry.id}`}>
      <div className="flex flex-col px-4 py-4 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Stack gap="tight">
            <div className="flex flex-wrap items-center gap-2">
              <ModelProviderIcon provider={entry.provider} size="sm" />
              <span className="text-s font-medium fg-primary">
                {displayLabelForEntry(entry)}
              </span>
              <Badge>{entry.provider}</Badge>
              {entry.chatMode === 'terminal' && (
                <Badge data-testid={`audit-chat-mode-badge-${entry.id}`}>
                  Terminal
                </Badge>
              )}
              <Badge tone={statusBadgeTone(entry.status)}>
                {formatStatus(entry.status)}
              </Badge>
              {entry.aiCreditsRouted && !entry.modelGatewayRouted && (
                <Badge
                  data-testid={`audit-ai-credits-badge-${entry.id}`}
                  title="This run's LLM traffic was routed through your AI Credits."
                >
                  AI Credits
                </Badge>
              )}
            </div>
            <p className="text-xs fg-secondary">
              {new Date(entry.startedAt).toLocaleString()}
              {entry.model ? ` · ${entry.model}` : ''}
              {entry.repoLabel ? ` · ${entry.repoLabel}` : ''}
            </p>
          </Stack>
          <div className="flex items-center gap-3">
            {entry.hasTranscript && (
              <Button
                size="compact"
                onClick={onOpenTranscript}
                data-testid={`audit-transcript-button-${entry.id}`}
              >
                Transcript
              </Button>
            )}
            {entry.linkTarget &&
              entry.linkTarget.kind !== 'pipeline-editor' && (
                <Button
                  size="compact"
                  onClick={onInspect}
                  data-testid={`audit-inspect-button-${entry.id}`}
                >
                  <AppCatalogExternalIcon size="sm" />
                  Inspect
                </Button>
              )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 text-xs fg-secondary">
          <div className="flex flex-wrap gap-4">
            <AuditDuration entry={entry} />
            <span>{entry.messageCount} messages</span>
            <span>{entry.toolUseCount} tool uses</span>
            <span>{entry.subAgentCount} sub-agents</span>
            {costLabel !== null ? (
              <span data-testid={`audit-cost-${entry.id}`}>{costLabel}</span>
            ) : null}
          </div>
          <span data-testid={`audit-tokens-${entry.id}`}>
            {formatMetric(entry)}
          </span>
        </div>

        {entry.error && (
          <p>
            <StatusLabel size="s">{entry.error}</StatusLabel>
          </p>
        )}
      </div>
    </Surface>
  );
}

const noop = (): void => undefined;

function AuditEntryListSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading audit entries"
      testId="audit-trail-loading"
    >
      <Stack gap="item">
        {SAMPLE_AUDIT_ENTRIES.map((entry) => (
          <AuditEntryCard
            key={entry.id}
            entry={entry}
            onOpenTranscript={noop}
            onInspect={noop}
          />
        ))}
      </Stack>
    </Skeleton>
  );
}

interface DurationRowProps {
  label: string;
  entry: AgentAuditEntry;
}

function DurationRow({ label, entry }: DurationRowProps): JSX.Element {
  return (
    <Stack gap="tight">
      <p className="text-2xs fg-secondary">{label}</p>
      <AuditDuration entry={entry} className="font-mono text-xs fg-primary" />
    </Stack>
  );
}

async function openEntry(entry: AgentAuditEntry): Promise<void> {
  const workspaceId = auditEntryWorkspaceId(entry);
  if (
    workspaceId !== undefined &&
    !(await switchContextForWorkspace(workspaceId))
  ) {
    return;
  }
  const linkTarget = entry.linkTarget;
  if (!linkTarget) {
    return;
  }

  if (linkTarget.kind === 'worktree-chat') {
    await openWorktreeChatLink(linkTarget);
    return;
  }

  if (linkTarget.kind === 'standalone-chat') {
    const workspaceId = linkTarget.projectId ?? linkTarget.worktreeId;
    if (!workspaceId) {
      return;
    }
    await useStandaloneChatStore.getState().switchChatProject(workspaceId);
    if (linkTarget.chatId) {
      await useStandaloneChatStore.getState().selectChat(linkTarget.chatId);
    }
    useNavigationStore.getState().navigate('chat');
    return;
  }

  if (linkTarget.kind === 'app-advisor') {
    void window.api.appAdvisor.openWindow({
      focus: true,
      ...(linkTarget.chatId ? { chatId: linkTarget.chatId } : {}),
    });
    return;
  }

  if (
    linkTarget.kind === 'pipeline-execution' &&
    linkTarget.pipelineExecutionId
  ) {
    await openPipelineExecutionFromUi({
      executionId: linkTarget.pipelineExecutionId,
    });
  }
}

type HistoryOperation = 'refresh' | 'more';

export function AuditTrailPage(): JSX.Element {
  useObservabilityEntriesInterest();
  const initialize = useObservabilityStore((s) => s.initialize);
  const refreshHistory = useObservabilityStore((s) => s.refreshHistory);
  const loadMoreHistory = useObservabilityStore((s) => s.loadMoreHistory);
  const loadTranscript = useObservabilityStore((s) => s.loadTranscript);
  const historyEntries = useObservabilityStore((s) => s.historyEntries);
  const loadingHistory = useObservabilityStore((s) => s.loadingHistory);
  const nextCursor = useObservabilityStore((s) => s.nextCursor);
  const generation = useObservabilityStore((s) => s.historyScopeVersion);
  const historyReadId = useRef(0);
  const retryInFlight = useRef(false);
  const [historyResult, setHistoryResult] = useState<{
    request: AgentAuditHistoryRequest;
    generation: number;
    failed?: HistoryOperation;
    retrying?: boolean;
  } | null>(null);

  const [search, setSearch] = useState('');
  const [provider, setProvider] =
    useState<AgentAuditHistoryRequest['provider']>('all');
  const [status, setStatus] = useState<'all' | AgentAuditStatus>('all');
  const [eventType, setEventType] = useState<'all' | AgentAuditEventType>(
    'all',
  );
  const [contextFilter, setContextFilter] = useState<'context' | 'all'>(
    'context',
  );
  const [exporting, setExporting] = useState(false);
  const [transcriptEntry, setTranscriptEntry] =
    useState<AgentAuditEntry | null>(null);
  const [transcriptResponse, setTranscriptResponse] =
    useState<AgentAuditTranscriptResponse | null>(null);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [transcriptViewMode, setTranscriptViewMode] = useState<'rich' | 'raw'>(
    'rich',
  );
  const transcriptRequestIdRef = useRef(0);
  const { context: scopingContext, isInContext } = useContextScopedWorkspaces();
  const visibleHistoryEntries = useMemo(
    () =>
      contextFilter === 'all'
        ? historyEntries
        : historyEntries.filter((entry) => {
            const workspaceId = auditEntryWorkspaceId(entry);
            return workspaceId === undefined || isInContext(workspaceId);
          }),
    [contextFilter, historyEntries, isInContext],
  );
  const [retryHost] = useState(() => document.createElement('span'));
  const retryButton = useRef<HTMLButtonElement>(null);
  const restoreRetryFocus = useRef(false);
  const attachRetry = useCallback(
    (slot: HTMLSpanElement | null) => {
      if (!slot) {
        restoreRetryFocus.current =
          document.activeElement === retryButton.current;
        return;
      }
      slot.appendChild(retryHost);
      if (restoreRetryFocus.current) retryButton.current?.focus();
      restoreRetryFocus.current = false;
    },
    [retryHost],
  );
  const transcriptDisplayEntry =
    transcriptEntry === null
      ? null
      : (historyEntries.find((entry) => entry.id === transcriptEntry.id) ??
        transcriptEntry);

  useWorkspaceContextReset((): void => {
    transcriptRequestIdRef.current += 1;
    setTranscriptEntry(null);
    setTranscriptResponse(null);
    setTranscriptError(null);
    setLoadingTranscript(false);
  });

  const transcriptContentRef = useRef<HTMLDivElement>(null);
  const transcriptSearchInputRef = useRef<HTMLInputElement>(null);
  const transcriptSearchExecutor = useMemo(
    (): SearchExecutor =>
      createDomSearchExecutor(
        () => transcriptContentRef.current,
        () =>
          transcriptContentRef.current?.closest('[data-transcript-scroll]') ??
          transcriptContentRef.current,
      ),
    [],
  );
  const transcriptSearchExecutorRef = useRef<SearchExecutor>(
    transcriptSearchExecutor,
  );
  transcriptSearchExecutorRef.current = transcriptSearchExecutor;
  const transcriptSearch = useContentSearch(transcriptSearchExecutorRef);

  useEffect(() => {
    if (!transcriptEntry) return;
    function handleKeyDown(e: KeyboardEvent): void {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        transcriptSearchInputRef.current?.focus();
      }
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return (): void =>
      document.removeEventListener('keydown', handleKeyDown, true);
  }, [transcriptEntry]);

  const filterRequest = useMemo<AgentAuditHistoryRequest>(
    () => ({ search, provider, status, eventType }),
    [search, provider, status, eventType],
  );
  const readHistory = useCallback(
    async (operation: HistoryOperation, retrying = false): Promise<void> => {
      if (retrying && retryInFlight.current) return;
      if (
        operation === 'more' &&
        useObservabilityStore.getState().loadingHistory
      )
        return;
      const id = ++historyReadId.current;
      retryInFlight.current = retrying;
      const isCurrent = (): boolean =>
        id === historyReadId.current &&
        generation === useObservabilityStore.getState().historyScopeVersion;
      setHistoryResult((previous) =>
        retrying && previous ? { ...previous, retrying } : null,
      );
      try {
        if (operation === 'refresh') {
          await initialize();
          if (!isCurrent()) return;
          await refreshHistory(filterRequest);
        } else {
          await loadMoreHistory(filterRequest);
        }
        if (isCurrent()) {
          flushSync(() =>
            setHistoryResult({ request: filterRequest, generation }),
          );
        }
      } catch (error) {
        if (!isCurrent()) {
          const staleError = resolveClientAppError(error);
          if (toAppError(staleError)?.code !== 'external.state_changed')
            reportClientAppError(staleError);
          return;
        }
        reportClientAppError(error);
        setHistoryResult((previous) =>
          retrying && previous
            ? { ...previous, retrying: false }
            : { request: filterRequest, generation, failed: operation },
        );
      } finally {
        if (id === historyReadId.current) retryInFlight.current = false;
      }
    },
    [generation, filterRequest, initialize, loadMoreHistory, refreshHistory],
  );

  useEffect(() => {
    void readHistory('refresh');
    return (): void => {
      historyReadId.current += 1;
    };
  }, [readHistory]);

  const currentResult =
    historyResult?.request === filterRequest &&
    historyResult.generation === generation
      ? historyResult
      : null;
  const failed = currentResult?.failed;
  const retrySlot = failed ? <span ref={attachRetry} /> : null;
  const canLoadMore =
    currentResult !== null && !failed && !loadingHistory && !!nextCursor;
  const fillContext =
    contextFilter === 'context' && visibleHistoryEntries.length < 50;
  useEffect(() => {
    if (canLoadMore && fillContext) void readHistory('more');
  }, [canLoadMore, fillContext, readHistory, nextCursor]);

  const observeSentinel = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const observer = new IntersectionObserver(
        ([entry]) => {
          if (entry?.isIntersecting && node.isConnected) {
            void readHistory('more');
          }
        },
        { rootMargin: '200px' },
      );
      observer.observe(node);
      return (): void => observer.disconnect();
    },
    [readHistory],
  );

  const handleExport = useCallback(async (): Promise<void> => {
    setExporting(true);
    try {
      const allEntries: AgentAuditEntry[] = [];
      let cursor: string | undefined;

      for (;;) {
        const response = await window.api.observability.loadHistory({
          limit: 200,
          ...filterRequest,
          cursor,
        });
        allEntries.push(...response.entries);
        cursor = response.nextCursor;
        if (!cursor) {
          break;
        }
      }

      const exportEntries =
        contextFilter === 'all'
          ? allEntries
          : allEntries.filter((entry) => {
              const workspaceId = auditEntryWorkspaceId(entry);
              return workspaceId === undefined || isInContext(workspaceId);
            });
      const csv = entriesToCsv(exportEntries);
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      downloadCsv(csv, `canopy-audit-${timestamp}.csv`);
      trackProductEvent('Audit trail exported', {
        entry_count: exportEntries.length,
        context_filter: contextFilter,
        has_search: search.trim().length > 0,
      });
    } finally {
      setExporting(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, provider, status, eventType, contextFilter, isInContext]);

  const handleOpenTranscript = useCallback(
    async (entry: AgentAuditEntry): Promise<void> => {
      const requestId = transcriptRequestIdRef.current + 1;
      transcriptRequestIdRef.current = requestId;
      setTranscriptEntry(entry);
      setTranscriptResponse(null);
      setTranscriptError(null);
      setTranscriptViewMode('rich');
      setLoadingTranscript(true);
      try {
        const response = await loadTranscript(entry);
        if (transcriptRequestIdRef.current !== requestId) {
          return;
        }
        setTranscriptResponse(response);
      } catch (error) {
        if (transcriptRequestIdRef.current !== requestId) {
          return;
        }
        setTranscriptError(
          error instanceof Error ? error.message : 'Failed to load transcript.',
        );
      } finally {
        if (transcriptRequestIdRef.current === requestId) {
          setLoadingTranscript(false);
        }
      }
    },
    [loadTranscript],
  );

  const historyCards = useMemo(
    () =>
      visibleHistoryEntries.map((entry) => (
        <AuditEntryCard
          key={entry.id}
          entry={entry}
          onOpenTranscript={() => {
            void handleOpenTranscript(entry);
          }}
          onInspect={() => {
            void openEntry(entry);
          }}
        />
      )),
    [visibleHistoryEntries, handleOpenTranscript],
  );

  return (
    <section
      className="page-scroll-gutter flex h-full flex-col overflow-y-auto"
      data-testid="page-audit"
    >
      {failed &&
        createPortal(
          <NoticeButton
            ref={retryButton}
            busy={currentResult?.retrying}
            busyLabel={TRYING_AGAIN_LABEL}
            aria-disabled={currentResult?.retrying}
            onClick={() => void readHistory(failed, true)}
          >
            {TRY_AGAIN_LABEL}
          </NoticeButton>,
          retryHost,
        )}
      <PageTitlebar />
      <PageContent bottomInset="tight" className="shrink-0">
        <Stack gap="group">
          <PageHeader
            title="Audit trail"
            description="Chronological summaries of chat turns, helper tasks, and workflow agent steps."
            actions={
              <Button
                variant="secondary"
                size="compact"
                onClick={() => {
                  void handleExport();
                }}
                disabled={exporting}
              >
                <AppCatalogDownload width="14" height="14" aria-hidden="true" />
                {exporting ? 'Exporting…' : 'Export CSV'}
              </Button>
            }
          />

          <PageSearchRow testId="audit-trail-search-row">
            <PageSearchField
              value={search}
              onValueChange={setSearch}
              placeholder="Search the audit trail"
              aria-label="Search the audit trail"
              data-testid="audit-trail-search"
              clearTestId="audit-trail-search-clear"
            />
            <PageSearchControls>
              <PageSearchFilters
                filters={[
                  ...(scopingContext !== undefined
                    ? [
                        pageFilter<'context'>({
                          key: 'context',
                          title: 'Scope',
                          anyLabel: 'All contexts',
                          options: [
                            { value: 'context', label: 'Selected context' },
                          ],
                          selected:
                            contextFilter === 'context' ? ['context'] : [],
                          onToggle: (): void => setContextFilter('context'),
                          onClear: (): void => setContextFilter('all'),
                          testId: 'audit-trail-context-filter',
                        }),
                      ]
                    : []),
                  pageFilter<AuditTrailProvider>({
                    key: 'provider',
                    title: 'Provider',
                    anyLabel: 'All providers',
                    options: AUDIT_TRAIL_PROVIDERS.map((value) => ({
                      value,
                      label: getModelCatalogProviderLabel(value),
                    })),
                    selected: auditTrailProviderSelection(provider),
                    onToggle: (value): void =>
                      setProvider(provider === value ? 'all' : value),
                    onClear: (): void => setProvider('all'),
                    testId: 'audit-trail-provider-filter',
                  }),
                  pageFilter<AgentAuditStatus>({
                    key: 'status',
                    title: 'Status',
                    anyLabel: 'All statuses',
                    options: AUDIT_TRAIL_STATUSES.map((value) => ({
                      value,
                      label: formatStatus(value),
                    })),
                    selected: status === 'all' ? [] : [status],
                    onToggle: (value): void =>
                      setStatus(status === value ? 'all' : value),
                    onClear: (): void => setStatus('all'),
                    testId: 'audit-trail-status-filter',
                  }),
                  pageFilter<AgentAuditEventType>({
                    key: 'event',
                    title: 'Event',
                    anyLabel: 'All events',
                    options: AGENT_AUDIT_EVENT_TYPES.map((value) => ({
                      value,
                      label: EVENT_TYPE_FILTER_LABELS[value],
                    })),
                    selected: eventType === 'all' ? [] : [eventType],
                    onToggle: (value): void =>
                      setEventType(eventType === value ? 'all' : value),
                    onClear: (): void => setEventType('all'),
                    testId: 'audit-trail-event-type-filter',
                  }),
                ]}
                onClearAll={(): void => {
                  setContextFilter('all');
                  setProvider('all');
                  setStatus('all');
                  setEventType('all');
                }}
                testId="audit-trail-filter"
              />
            </PageSearchControls>
          </PageSearchRow>
          {failed && visibleHistoryEntries.length > 0 && (
            <ErrorBanner
              errorSource="audit-history"
              errorRecordingDisabled
              error={
                failed === 'more'
                  ? 'Couldn’t load older audit entries.'
                  : 'Couldn’t refresh the audit trail.'
              }
              primaryAction={retrySlot}
            />
          )}
        </Stack>
      </PageContent>

      <div className="min-h-0 flex-1 overflow-auto">
        <PageContent>
          <Stack gap="item" data-testid="audit-entry-list">
            {visibleHistoryEntries.length === 0 && !currentResult ? (
              <DelayedLoadingPlaceholder slowNote="Still loading audit entries…">
                <AuditEntryListSkeleton />
              </DelayedLoadingPlaceholder>
            ) : null}
            {failed && visibleHistoryEntries.length === 0 && (
              <ErrorState
                message="Couldn’t load the audit trail."
                secondaryAction={retrySlot}
              />
            )}
            {historyCards}

            {visibleHistoryEntries.length === 0 && currentResult && !failed && (
              <EmptyState title="No audit entries yet." />
            )}

            {loadingHistory && !failed && visibleHistoryEntries.length > 0 && (
              <div className="flex justify-center py-4 text-s fg-secondary">
                <LoadingIndicator />
              </div>
            )}

            {canLoadMore && !fillContext && (
              <div ref={observeSentinel} className="h-1" aria-hidden="true" />
            )}
          </Stack>
        </PageContent>
      </div>
      {transcriptDisplayEntry && (
        <DialogModal
          inset="flush"
          onClose={() => {
            transcriptRequestIdRef.current += 1;
            transcriptSearch.close();
            setTranscriptEntry(null);
            setTranscriptResponse(null);
            setTranscriptError(null);
            setLoadingTranscript(false);
          }}
          title="Transcript"
          subtitle={`${displayLabelForEntry(transcriptDisplayEntry)} · ${new Date(transcriptDisplayEntry.startedAt).toLocaleString()}`}
          maxWidth="4xl"
          height="80vh"
        >
          <div
            className="flex min-h-0 flex-1 flex-col"
            data-testid="audit-transcript-modal"
          >
            <Surface variant="section" boundary="bottom">
              <div className="flex flex-wrap items-center gap-3 px-6 py-3">
                <div className="text-s fg-secondary">
                  {transcriptResponse?.type === 'success' &&
                  transcriptResponse.truncation.truncated
                    ? `Transcript truncated at ${transcriptResponse.truncation.maxBytes.toLocaleString()} bytes.`
                    : 'View the captured raw sidecar or the reconstructed rich transcript.'}
                </div>
                <FindBar
                  query={transcriptSearch.query}
                  onQueryChange={transcriptSearch.setQuery}
                  currentIndex={transcriptSearch.currentIndex}
                  totalCount={transcriptSearch.totalCount}
                  onNext={transcriptSearch.goToNext}
                  onPrevious={transcriptSearch.goToPrevious}
                  inputRef={transcriptSearchInputRef}
                  className="ml-auto"
                />
                <SegmentedControl<'rich' | 'raw'>
                  label="Transcript view"
                  value={transcriptViewMode}
                  width="content"
                  options={[
                    {
                      value: 'rich',
                      label: 'Rich',
                      dataTestId: 'audit-transcript-mode-rich',
                    },
                    {
                      value: 'raw',
                      label: 'Raw',
                      dataTestId: 'audit-transcript-mode-raw',
                    },
                  ]}
                  onChange={setTranscriptViewMode}
                />
              </div>
            </Surface>

            <div
              className="min-h-0 flex-1 overflow-auto"
              data-transcript-scroll
            >
              <Surface variant="section" boundary="bottom">
                <div className="grid gap-3 px-6 py-4 md:grid-cols-3">
                  <DurationRow
                    label="Duration"
                    entry={transcriptDisplayEntry}
                  />
                  <IdentifierRow
                    label="Project ID"
                    value={transcriptDisplayEntry.projectId}
                  />
                  <IdentifierRow
                    label={`${WORKTREE_UNIT_LABEL} ID`}
                    value={transcriptDisplayEntry.worktreeId}
                  />
                  <IdentifierRow
                    label={`${CHAT_UNIT_LABEL} ID`}
                    value={transcriptDisplayEntry.chatId}
                  />
                  <IdentifierRow
                    label="Session ID"
                    value={transcriptDisplayEntry.sdkSessionId}
                  />
                  <IdentifierRow
                    label="Repo ID"
                    value={transcriptDisplayEntry.repoId}
                  />
                  <IdentifierRow
                    label="Repo label"
                    value={transcriptDisplayEntry.repoLabel}
                  />
                  <RequestedSpeedRow entry={transcriptDisplayEntry} />
                  <IdentifierRow
                    label="Cost"
                    value={
                      formatAuditCostLabel(transcriptDisplayEntry) ?? undefined
                    }
                    testId="audit-transcript-cost"
                    monospace={
                      transcriptDisplayEntry.observedCost?.status !==
                        'unpriced' &&
                      transcriptDisplayEntry.observedCost?.status !==
                        'partially_priced'
                    }
                  />
                </div>
              </Surface>

              {transcriptResponse?.type === 'success' &&
                transcriptResponse.injectedPrompts.length > 0 && (
                  <Surface
                    variant="section"
                    boundary="bottom"
                    data-testid="audit-transcript-injected-prompts"
                  >
                    <div className="flex flex-col px-6 py-4 gap-3">
                      <div>
                        <Heading level={3} variant="title">
                          Injected prompts
                        </Heading>
                        <p className="text-xs fg-secondary">
                          Prompts {brandText.appName} injected outside the
                          user's original text.
                        </p>
                      </div>
                      {transcriptResponse.injectedPrompts.map(
                        (prompt, index) => (
                          <Surface
                            key={`${prompt.kind}-${String(index)}`}
                            variant="subtle"
                            gap="item"
                            padding="compact"
                          >
                            <Stack gap="tight">
                              <p className="text-xs font-medium fg-primary">
                                {prompt.kind === 'system_prompt_append'
                                  ? 'System prompt'
                                  : prompt.kind === 'org_memory'
                                    ? 'Organization memory'
                                    : prompt.kind === 'local_memory'
                                      ? 'Local memory'
                                      : 'Plan mode developer instructions'}
                              </p>
                              <p className="text-xs fg-secondary">
                                {prompt.provider} ·{' '}
                                {formatInjectedPromptCondition(
                                  prompt.applicationCondition,
                                )}
                              </p>
                            </Stack>
                            <CodeBlock
                              variant="document"
                              size="xs"
                              wrap="words"
                              tone="primary"
                              replay="block"
                            >
                              {prompt.text}
                            </CodeBlock>
                          </Surface>
                        ),
                      )}
                    </div>
                  </Surface>
                )}

              <div ref={transcriptContentRef} className="px-6 py-4">
                {loadingTranscript ? (
                  <div
                    className="flex min-h-60 items-center justify-center gap-3 text-s fg-secondary"
                    data-testid="audit-transcript-loading"
                  >
                    <LoadingSpinner tone="secondary" />
                    Loading transcript…
                  </div>
                ) : transcriptError ? (
                  <div className="flex min-h-60 items-center justify-center">
                    <ErrorState
                      space="panel"
                      message={transcriptError}
                      testId="audit-transcript-error"
                    />
                  </div>
                ) : transcriptResponse?.type !== 'success' ? (
                  <div
                    className="flex min-h-60 items-center justify-center text-s fg-secondary"
                    data-testid="audit-transcript-not-available"
                  >
                    Transcript not available.
                  </div>
                ) : transcriptViewMode === 'raw' ? (
                  <CodeBlock
                    variant="audit-transcript"
                    wrap="none"
                    data-testid="audit-transcript-raw"
                  >
                    {transcriptResponse.lines.join('\n')}
                  </CodeBlock>
                ) : (
                  <Surface variant="subtle">
                    <div className="px-3 py-2">
                      <TranscriptViewer
                        transcriptKey={`audit:${transcriptDisplayEntry.id}`}
                        lines={transcriptResponse.lines}
                        providerHint={transcriptResponse.providerHint}
                        closeOpenTurnAtEnd={
                          transcriptDisplayEntry.status !== 'running'
                        }
                        emptyMessage="No transcript available."
                        dataTestId="audit-transcript-rich"
                      />
                    </div>
                  </Surface>
                )}
              </div>
            </div>
          </div>
        </DialogModal>
      )}
    </section>
  );
}
