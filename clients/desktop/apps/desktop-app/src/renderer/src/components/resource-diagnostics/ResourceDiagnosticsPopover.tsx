import { useEffect, useId, useMemo, useState, type JSX } from 'react';
import type {
  ResourceGroupId,
  ResourceMonitorSnapshot,
  ResourceProcessSnapshot,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import { CHAT_LABEL } from '@canopy/protocol';
import {
  RESOURCE_HISTORY_MS,
  useResourceMonitorStore,
} from '@/stores/resourceMonitorStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useMemoryReportStore } from '@/stores/memoryReportStore';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { formatCpuPercent, formatMemoryBytes } from './format';
import { sleepPausedHolders } from './sleep-paused';
import {
  getResourceDiagnosticsSortState,
  setResourceDiagnosticsSortState,
  type ResourceDiagnosticsSortColumn,
  type ResourceDiagnosticsSortState,
} from './sortState';
import { RailIconButton } from '@canopy/ui-shared';
import {
  Button,
  Fact,
  FactList,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  Divider,
  ErrorBanner,
  EmptyStateRow,
  Inline,
  ListRow,
  Stack,
  Surface,
  Tooltip,
  DisclosureChevron,
  DisclosureToggle,
} from '@canopy/ui-shared/components';
import {
  type AppIcon,
  ChevronRightIcon,
  ResourceAgentIcon,
  ResourceAppProcessesIcon,
  ResourceBackgroundTabIcon,
  ResourceBrowserIcon,
  ResourceGpuIcon,
  ResourceGraphIcon,
  ResourceMainIcon,
  ResourceRendererIcon,
  ResourceServiceIcon,
  ResourceTerminalIcon,
  ResourceUtilityIcon,
  SettingsIcon,
  SnoozeIcon,
} from '@canopy/ui-shared/icons/AppIcons';

interface ResourceDiagnosticsPopoverProps {
  snapshot: ResourceMonitorSnapshot | null;
  error: string | null;
  onClose: () => void;
  loading?: boolean;
  sleepPausedCount: number;
}

const GROUP_LABELS: Record<ResourceGroupId, string> = {
  app: 'App',
  browser: 'Browser',
  codex: 'Codex',
  claude: 'Claude',
  chat: CHAT_LABEL,
  pipelines: 'Workflows',
  terminal: 'Terminal',
  scripts: 'Script',
  other: 'Other',
};

const GROUP_PRIORITY: Record<ResourceGroupId, number> = {
  app: 0,
  browser: 1,
  pipelines: 2,
  codex: 3,
  claude: 4,
  chat: 5,
  terminal: 6,
  scripts: 7,
  other: 8,
};

const ELECTRON_PROCESS_LABEL_PREFIX = 'Electron ';

const TREE_INDENT_PX = 12;

const TREE_INDENT_MAX_DEPTH = 4;

const APP_MANAGED_GROUPS: ReadonlySet<ResourceGroupId> =
  new Set<ResourceGroupId>(['app', 'other']);

interface FlattenedRow {
  id: string;
  groupId: ResourceGroupId;
  groupLabel: string;
  process: ResourceProcessSnapshot;
  secondaryText: string | null;
  navigationTarget: WorktreeNavigationTarget | null;
  attributionLabel: string | null;
  depth: number;
  hasChildren: boolean;
}

interface WorktreeNavigationTarget {
  projectId: string;
  worktreeId: string;
}

interface WorktreeAttribution extends WorktreeNavigationTarget {
  label: string;
  navigable: boolean;
}

interface ResourceDiagnosticsContext {
  projects: SidebarItem[];
  hasHydratedProjects: boolean;
}

interface InheritedRowContext {
  attributionLabel: string | null;
  navigationTarget: WorktreeNavigationTarget | null;
}

interface ResourceRowDetails extends InheritedRowContext {
  secondaryText: string | null;
}

function getProcessPathSegment(process: ResourceProcessSnapshot): string {
  if (typeof process.pid === 'number' && process.pid > 0) {
    return `${process.id}:pid:${process.pid}`;
  }
  return process.id;
}

function compareByGroupPriority(
  a: Pick<FlattenedRow, 'groupId'>,
  b: Pick<FlattenedRow, 'groupId'>,
): number {
  return GROUP_PRIORITY[a.groupId] - GROUP_PRIORITY[b.groupId];
}

function compareByGroupThenName(
  a: Pick<FlattenedRow, 'groupId' | 'process'>,
  b: Pick<FlattenedRow, 'groupId' | 'process'>,
): number {
  const priorityDelta = compareByGroupPriority(a, b);
  if (priorityDelta !== 0) return priorityDelta;
  return getProcessDisplayLabel(a.process).localeCompare(
    getProcessDisplayLabel(b.process),
  );
}

function compareByGroupNameThenId(
  a: Pick<FlattenedRow, 'id' | 'groupId' | 'process'>,
  b: Pick<FlattenedRow, 'id' | 'groupId' | 'process'>,
): number {
  const primary = compareByGroupThenName(a, b);
  if (primary !== 0) return primary;
  return a.id.localeCompare(b.id);
}

function compareNumeric(a: number, b: number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareRows(
  a: Pick<FlattenedRow, 'id' | 'groupId' | 'process'>,
  b: Pick<FlattenedRow, 'id' | 'groupId' | 'process'>,
  sort: ResourceDiagnosticsSortState,
): number {
  const sign = sort.direction === 'asc' ? 1 : -1;
  if (sort.column === 'name') {
    const groupDelta = compareByGroupPriority(a, b);
    if (groupDelta !== 0) return groupDelta;
    const nameDelta = getProcessDisplayLabel(a.process).localeCompare(
      getProcessDisplayLabel(b.process),
    );
    if (nameDelta !== 0) return sign * nameDelta;
    const memoryDelta = compareNumeric(
      b.process.memoryRssBytes,
      a.process.memoryRssBytes,
    );
    if (memoryDelta !== 0) return memoryDelta;
    return a.id.localeCompare(b.id);
  }

  const primary =
    sort.column === 'cpu'
      ? compareNumeric(a.process.cpuPercent, b.process.cpuPercent)
      : compareNumeric(a.process.memoryRssBytes, b.process.memoryRssBytes);
  if (primary !== 0) return sign * primary;
  return compareByGroupNameThenId(a, b);
}

function shouldRenderProcess(process: ResourceProcessSnapshot): boolean {
  return !(
    process.kind === 'codex-app-server-pool' && typeof process.pid !== 'number'
  );
}

function getProcessIcon(process: ResourceProcessSnapshot): AppIcon {
  switch (process.kind) {
    case 'electron-main':
      return ResourceMainIcon;
    case 'electron-renderer':
      return ResourceRendererIcon;
    case 'electron-gpu':
      return ResourceGpuIcon;
    case 'electron-utility':
      return ResourceUtilityIcon;
    case 'in-app-browser':
      return process.metadata?.type === 'browser' &&
        !process.metadata.browser.visible
        ? ResourceBackgroundTabIcon
        : ResourceBrowserIcon;
    case 'codex-app-server-pool':
    case 'chat-provider':
      return ResourceAgentIcon;
    case 'terminal':
    case 'script':
    case 'hook':
      return ResourceTerminalIcon;
    case 'pipeline-execution':
    case 'pipeline-step':
      return ResourceGraphIcon;
    case 'other':
      return process.groupId === 'app'
        ? ResourceServiceIcon
        : ResourceUtilityIcon;
  }
}

function getProcessDisplayLabel(process: ResourceProcessSnapshot): string {
  if (
    process.groupId !== 'app' ||
    !process.label.startsWith(ELECTRON_PROCESS_LABEL_PREFIX)
  ) {
    return process.label;
  }
  const stripped = process.label.slice(ELECTRON_PROCESS_LABEL_PREFIX.length);
  if (stripped.length === 0) {
    return process.label;
  }
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

function adoptChildProcesses(
  items: ResourceProcessSnapshot[],
): ResourceProcessSnapshot[] {
  const parentsByPid = new Map<number, ResourceProcessSnapshot>();
  for (const item of items) {
    if (typeof item.pid === 'number' && item.groupId !== 'app') {
      parentsByPid.set(item.pid, item);
    }
  }
  const adopted = new Map<ResourceProcessSnapshot, ResourceProcessSnapshot[]>();
  const roots: ResourceProcessSnapshot[] = [];
  for (const item of items) {
    const parent =
      item.metadata?.type === 'generic' && typeof item.ppid === 'number'
        ? parentsByPid.get(item.ppid)
        : undefined;
    if (parent && parent !== item) {
      adopted.set(parent, [...(adopted.get(parent) ?? []), item]);
    } else {
      roots.push(item);
    }
  }
  const withChildren = (
    item: ResourceProcessSnapshot,
  ): ResourceProcessSnapshot => {
    const children = (adopted.get(item) ?? []).map(withChildren);
    if (children.length === 0) return item;
    return {
      ...item,
      cpuPercent: children.reduce(
        (total, child) => total + child.cpuPercent,
        item.cpuPercent,
      ),
      memoryRssBytes: children.reduce(
        (total, child) => total + child.memoryRssBytes,
        item.memoryRssBytes,
      ),
      processCount: children.reduce(
        (total, child) => total + child.processCount,
        item.processCount,
      ),
      children: [...(item.children ?? []), ...children],
    };
  };
  return roots.map(withChildren);
}

function getRootProcesses(
  snapshot: ResourceMonitorSnapshot,
): ResourceProcessSnapshot[] {
  return adoptChildProcesses(
    snapshot.groups.flatMap((group) =>
      group.items
        .filter(shouldRenderProcess)
        .map((item) =>
          item.groupId === group.id ? item : { ...item, groupId: group.id },
        ),
    ),
  );
}

function getAppManagedTotals(roots: ResourceProcessSnapshot[]): {
  cpuPercent: number;
  memoryRssBytes: number;
} {
  const appRoots = roots.filter((root) => APP_MANAGED_GROUPS.has(root.groupId));
  return {
    cpuPercent: appRoots.reduce((total, root) => total + root.cpuPercent, 0),
    memoryRssBytes: appRoots.reduce(
      (total, root) => total + root.memoryRssBytes,
      0,
    ),
  };
}

const PREVIEW_COUNT = 5;

function flattenRows(
  roots: ResourceProcessSnapshot[],
  sort: ResourceDiagnosticsSortState,
  context: ResourceDiagnosticsContext,
  expanded: ReadonlySet<string>,
  showAll: boolean,
): FlattenedRow[] {
  const rows: FlattenedRow[] = [];
  const rootRows = roots.map((item) => {
    const details = deriveRowDetails(item, context, null);
    return {
      id: `${item.groupId}:${getProcessPathSegment(item)}`,
      groupId: item.groupId,
      groupLabel: GROUP_LABELS[item.groupId],
      process: item,
      secondaryText: details.secondaryText,
      navigationTarget: details.navigationTarget,
      attributionLabel: details.attributionLabel,
      depth: 0,
      hasChildren: (item.children ?? []).some(shouldRenderProcess),
      path: getProcessPathSegment(item),
    };
  });

  const appendProcess = (row: FlattenedRow & { path: string }): void => {
    rows.push(row);
    if (!expanded.has(row.id)) return;
    const children = [...(row.process.children ?? [])]
      .filter(shouldRenderProcess)
      .map((child) => {
        const childSegment = getProcessPathSegment(child);
        const path = `${row.path}:child:${childSegment}`;
        const details = deriveRowDetails(child, context, {
          attributionLabel: row.attributionLabel,
          navigationTarget: row.navigationTarget,
        });
        return {
          id: `${row.groupId}:${path}`,
          groupId: row.groupId,
          groupLabel: row.groupLabel,
          process: child,
          secondaryText: details.secondaryText,
          navigationTarget: details.navigationTarget,
          attributionLabel: details.attributionLabel,
          depth: row.depth + 1,
          hasChildren: (child.children ?? []).some(shouldRenderProcess),
          path,
        };
      })
      .sort((a, b) => compareRows(a, b, sort));
    children.forEach(appendProcess);
  };

  rootRows.sort((a, b) => compareRows(a, b, sort));
  const visible = showAll ? rootRows : rootRows.slice(0, PREVIEW_COUNT);
  visible.forEach(appendProcess);
  return rows;
}

function resolveWorktreeAttribution(
  context: ResourceDiagnosticsContext,
  target: WorktreeNavigationTarget,
): WorktreeAttribution {
  const project = context.projects.find(
    (candidate) => candidate.id === target.projectId,
  );
  const worktree =
    project && project.type !== 'cowork'
      ? project.worktrees.find(
          (candidate) => candidate.uuid === target.worktreeId,
        )
      : undefined;
  const workspaceLabel = project?.name ?? target.projectId;
  const worktreeLabel =
    worktree?.branchName ?? worktree?.displayName ?? target.worktreeId;
  return {
    ...target,
    label: `${workspaceLabel} / ${worktreeLabel}`,
    navigable: canNavigateToWorktreeFromSidebarItems(
      context.projects,
      target.projectId,
      target.worktreeId,
      context.hasHydratedProjects,
    ),
  };
}

function pidLabel(process: ResourceProcessSnapshot): string | null {
  return typeof process.pid === 'number' && process.pid > 0
    ? `PID ${process.pid}`
    : null;
}

function deriveInheritedRowDetails(
  process: ResourceProcessSnapshot,
  inherited: InheritedRowContext | null,
): ResourceRowDetails | null {
  if (!inherited?.attributionLabel) {
    return null;
  }
  const parts = [inherited.attributionLabel, pidLabel(process)].filter(
    (part): part is string => Boolean(part),
  );
  return {
    secondaryText: parts.join(' / '),
    attributionLabel: inherited.attributionLabel,
    navigationTarget: inherited.navigationTarget,
  };
}

function deriveRowDetails(
  process: ResourceProcessSnapshot,
  context: ResourceDiagnosticsContext,
  inherited: InheritedRowContext | null,
): ResourceRowDetails {
  const meta = process.metadata;
  if (!meta) {
    return (
      deriveInheritedRowDetails(process, inherited) ?? {
        secondaryText: null,
        attributionLabel: inherited?.attributionLabel ?? null,
        navigationTarget: inherited?.navigationTarget ?? null,
      }
    );
  }
  if (meta.type === 'codex-pool') {
    const { codexPool } = meta;
    const pidLabel =
      typeof process.pid === 'number' && process.pid > 0
        ? `PID ${process.pid}`
        : 'not running';
    if (codexPool.pooled === false) {
      return {
        secondaryText: `Dedicated pool / ${codexPool.clientCount} clients / ${pidLabel}`,
        attributionLabel: null,
        navigationTarget: null,
      };
    }
    const label = codexPool.poolKeyLabel ?? '';
    if (label === 'Default pool') {
      return {
        secondaryText: `Default pool / ${codexPool.clientCount} clients / ${pidLabel}`,
        attributionLabel: null,
        navigationTarget: null,
      };
    }
    if (label === 'Dedicated pool') {
      return {
        secondaryText: `Dedicated pool / ${codexPool.clientCount} clients / ${pidLabel}`,
        attributionLabel: null,
        navigationTarget: null,
      };
    }
    const envMatch = /^Env pool ([0-9a-fA-F]{8})$/.exec(label);
    const hash8 = envMatch?.[1] ?? label;
    return {
      secondaryText: `Env pool ${hash8} / ${codexPool.clientCount} clients / ${pidLabel}`,
      attributionLabel: null,
      navigationTarget: null,
    };
  }
  if (meta.type === 'pipeline') {
    const pipelineMeta = meta.pipeline;
    const shortExecutionId = pipelineMeta.executionId.slice(0, 8);
    if (pipelineMeta.jobId && pipelineMeta.stepId) {
      const pidLabel =
        typeof process.pid === 'number' && process.pid > 0
          ? `PID ${process.pid}`
          : 'not running';
      return {
        secondaryText: `${pipelineMeta.jobId} / ${pipelineMeta.stepId} / ${pidLabel}`,
        attributionLabel: null,
        navigationTarget: null,
      };
    }
    return {
      secondaryText: `Execution ${shortExecutionId}`,
      attributionLabel: null,
      navigationTarget: null,
    };
  }
  if (meta.type === 'browser') {
    const { browser } = meta;
    const attribution = resolveWorktreeAttribution(context, {
      projectId: browser.projectId,
      worktreeId: browser.worktreeId,
    });
    const parts = [
      attribution.label,
      pidLabel(process),
      browser.visible ? 'visible' : 'hidden',
      browser.status,
      browser.displayUrl,
    ].filter((part): part is string => Boolean(part));
    return {
      secondaryText: parts.join(' / '),
      attributionLabel: attribution.label,
      navigationTarget: attribution.navigable
        ? { projectId: browser.projectId, worktreeId: browser.worktreeId }
        : null,
    };
  }
  if (meta.type === 'script') {
    const { script } = meta;
    const attribution = resolveWorktreeAttribution(context, {
      projectId: script.projectId,
      worktreeId: script.worktreeId,
    });
    const parts = [
      attribution.label,
      pidLabel(process),
      script.repoName,
      script.invocation,
    ].filter((part): part is string => Boolean(part));
    return {
      secondaryText: parts.join(' / '),
      attributionLabel: attribution.label,
      navigationTarget: attribution.navigable
        ? { projectId: script.projectId, worktreeId: script.worktreeId }
        : null,
    };
  }
  if (meta.type === 'generic') {
    const inheritedDetails = deriveInheritedRowDetails(process, inherited);
    if (inheritedDetails) {
      return inheritedDetails;
    }
    return {
      secondaryText: pidLabel(process),
      attributionLabel: null,
      navigationTarget: null,
    };
  }
  return (
    deriveInheritedRowDetails(process, inherited) ?? {
      secondaryText: null,
      attributionLabel: null,
      navigationTarget: null,
    }
  );
}

const TREND_COLUMNS = 32;
const TREND_ROWS = 12;
const COLUMN_PITCH = 5;
const ROW_PITCH = 4;
const TREND_WIDTH = TREND_COLUMNS * COLUMN_PITCH;
const TREND_HEIGHT = TREND_ROWS * ROW_PITCH;

const TREND_METRICS = {
  cpu: {
    minimumRange: 10,
    highlight: 'var(--fg-accent)',
    fill: 'var(--bg-accent)',
  },
  memory: {
    minimumRange: 1024 ** 3,
    highlight: 'var(--chart-positive)',
    fill: 'var(--chart-categorical-5)',
  },
};

function ResourceSummary({
  snapshot,
}: {
  snapshot: ResourceMonitorSnapshot;
}): JSX.Element {
  const history = useResourceMonitorStore((state) => state.history);
  const latest = history[history.length - 1];
  let cursor = 0;
  const samples = Array.from({ length: TREND_COLUMNS }, (_, index) => {
    if (!latest) return undefined;
    const age =
      ((TREND_COLUMNS - 1 - index) * RESOURCE_HISTORY_MS) / (TREND_COLUMNS - 1);
    while (
      cursor < history.length &&
      history[cursor].time <= latest.time - age
    ) {
      cursor += 1;
    }
    return history[cursor - 1];
  });
  return (
    <div
      className="col-start-1 row-start-1 -mx-4 min-w-0 pb-1.5"
      data-testid="resource-diagnostics-popover-totals"
    >
      <Surface variant="popover-summary" padding="page-inline">
        <FactList
          layout="stacked"
          columns={2}
          columnGap="10"
          valueSize="large"
          size="xs"
        >
          <Fact label="CPU" numeric>
            <Stack gap="group">
              {formatCpuPercent(snapshot.cpuPercent)}%
              <ResourceTrend
                metric="cpu"
                values={samples.map((point) => point?.cpuPercent)}
              />
            </Stack>
          </Fact>
          <Fact label="Memory" numeric>
            <Stack gap="group">
              {formatMemoryBytes(snapshot.memoryRssBytes)}
              <ResourceTrend
                metric="memory"
                values={samples.map((point) => point?.memoryRssBytes)}
              />
            </Stack>
          </Fact>
        </FactList>
      </Surface>
      <Divider />
    </div>
  );
}

function ResourceTrend({
  metric,
  values,
}: {
  metric: keyof typeof TREND_METRICS;
  values: readonly (number | undefined)[];
}): JSX.Element {
  const id = useId();
  const { minimumRange, highlight, fill } = TREND_METRICS[metric];
  const readings = values.filter((value) => value !== undefined);
  const low = readings.length ? Math.min(...readings) : 0;
  const range = Math.max(Math.max(...readings) - low, minimumRange);
  return (
    <svg
      viewBox={`0 0 ${TREND_WIDTH} ${TREND_HEIGHT}`}
      className="block w-full"
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id={id}
          gradientUnits="userSpaceOnUse"
          x1="0"
          x2="0"
          y1="0"
          y2={TREND_HEIGHT}
        >
          <stop stopColor={highlight} />
          <stop offset="0.6" stopColor={fill} />
          <stop offset="1" stopColor={fill} stopOpacity="0.45" />
        </linearGradient>
        <radialGradient id={`${id}-backdrop`} gradientTransform="scale(1 1.6)">
          <stop offset="0.33" stopColor="var(--line-base)" stopOpacity="0.65" />
          <stop offset="1" stopColor="var(--line-base)" stopOpacity="0" />
        </radialGradient>
        <pattern
          id={`${id}-cell`}
          width={COLUMN_PITCH}
          height={ROW_PITCH}
          patternUnits="userSpaceOnUse"
        >
          <rect x="1" y="1" width="3" height="2" rx="0.25" />
        </pattern>
        <mask id={`${id}-grid`} style={{ maskType: 'alpha' }}>
          <rect
            width={TREND_WIDTH}
            height={TREND_HEIGHT}
            fill={`url(#${id}-cell)`}
          />
        </mask>
      </defs>
      <g mask={`url(#${id}-grid)`}>
        <rect
          width={TREND_WIDTH}
          height={TREND_HEIGHT}
          fill={`url(#${id}-backdrop)`}
        />
        {values.map((value, index) => {
          if (value === undefined) return null;
          const rows =
            1 + Math.round(((value - low) / range) * (TREND_ROWS - 2));
          const height = rows * ROW_PITCH;
          const x = index * COLUMN_PITCH;
          const y = TREND_HEIGHT - height;
          return (
            <g key={x}>
              <rect
                x={x}
                y={y}
                width={COLUMN_PITCH}
                height={height}
                fill={`url(#${id})`}
                opacity={0.75 + (0.25 * index) / (TREND_COLUMNS - 1)}
              />
              <rect
                x={x}
                y={y}
                width={COLUMN_PITCH}
                height={ROW_PITCH}
                fill={highlight}
              />
            </g>
          );
        })}
      </g>
    </svg>
  );
}

export function ResourceDiagnosticsPopover({
  snapshot,
  error,
  onClose,
  loading = false,
  sleepPausedCount,
}: ResourceDiagnosticsPopoverProps): JSX.Element {
  const openSettings = useNavigationStore((s) => s.openSettings);
  const navigate = useNavigationStore((s) => s.navigate);
  const selectWorktree = useChatStore((s) => s.selectWorktree);
  const projects = useProjectsStore((s) => s.projects);
  const hasHydratedProjects = useProjectsStore((s) => s.hasHydratedProjects);
  const [showAll, setShowAll] = useState(false);
  const [sort, setSortLocal] = useState<ResourceDiagnosticsSortState>(
    getResourceDiagnosticsSortState,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  function toggleExpanded(rowId: string): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(rowId)) next.add(rowId);
      return next;
    });
  }

  function setSort(next: ResourceDiagnosticsSortState): void {
    setResourceDiagnosticsSortState(next);
    setSortLocal(next);
  }

  function handleHeaderClick(column: ResourceDiagnosticsSortColumn): void {
    if (sort.column === column) {
      setSort({
        column,
        direction: sort.direction === 'asc' ? 'desc' : 'asc',
      });
      return;
    }
    setSort({ column, direction: column === 'name' ? 'asc' : 'desc' });
  }

  function handleOpenPerformanceSettings(): void {
    openSettings('performance');
    onClose();
  }

  function handleNavigateToWorktree(target: WorktreeNavigationTarget): void {
    navigate('main');
    selectWorktree(target.projectId, target.worktreeId);
    onClose();
  }

  const diagnosticsContext = useMemo(
    (): ResourceDiagnosticsContext => ({
      projects,
      hasHydratedProjects,
    }),
    [projects, hasHydratedProjects],
  );
  const roots = useMemo(
    () => (snapshot ? getRootProcesses(snapshot) : []),
    [snapshot],
  );
  const rows = useMemo(
    () => flattenRows(roots, sort, diagnosticsContext, expanded, showAll),
    [roots, sort, diagnosticsContext, expanded, showAll],
  );
  const appManagedTotals = useMemo(() => getAppManagedTotals(roots), [roots]);

  return (
    <div
      className="electron-no-drag flex max-h-[var(--floating-menu-max-height,100vh)] flex-col px-4 pt-4 pb-1"
      data-testid="resource-diagnostics-popover-content"
    >
      <div className="-mt-1 grid shrink-0">
        {snapshot ? (
          <ResourceSummary snapshot={snapshot} />
        ) : (
          <div className="col-start-1 row-start-1 min-w-0 pr-8 pb-2">
            {loading ? (
              <p className="text-xs fg-tertiary">Measuring resources…</p>
            ) : error ? (
              <ErrorBanner
                errorSource="resource-diagnostics-popover"
                className=""
                error="Resource metrics unavailable"
              />
            ) : (
              <EmptyStateRow title="No resource samples yet." />
            )}
          </div>
        )}
        <div className="col-start-1 row-start-1 -mr-1 flex aspect-square h-lh min-w-0 items-center justify-center self-start justify-self-end text-xs">
          <RailIconButton
            icon={SettingsIcon}
            aria-label="Open performance settings"
            tooltipLabel="Performance settings"
            data-testid="resource-diagnostics-popover-settings"
            onClick={handleOpenPerformanceSettings}
          />
        </div>
      </div>

      {snapshot && error && (
        <div className="shrink-0 pb-2">
          <ErrorBanner
            errorSource="resource-diagnostics-popover-error"
            className=""
            error="Resource metrics unavailable"
            testId="resource-diagnostics-popover-error"
          />
        </div>
      )}

      {snapshot && rows.length === 0 && (
        <div className="shrink-0">
          <EmptyStateRow title="No resource samples yet." />
        </div>
      )}

      {snapshot && rows.length > 0 && (
        <div className="flex min-h-23 flex-col">
          <DataTableFrame
            caption="Resource usage"
            layout="fixed"
            appearance="compact"
            fill
            maxHeight="21.75rem"
          >
            <DataTableHead sticky>
              <SortHeader
                label="Name"
                column="name"
                sort={sort}
                onClick={handleHeaderClick}
                align="start"
              />
              <SortHeader
                label="CPU"
                column="cpu"
                sort={sort}
                onClick={handleHeaderClick}
                align="end"
                width="3.5rem"
              />
              <SortHeader
                label="Memory"
                column="memory"
                sort={sort}
                onClick={handleHeaderClick}
                align="end"
                width="6rem"
              />
            </DataTableHead>
            <DataTableBody>
              {rows.map((row) => (
                <ResourceRow
                  key={row.id}
                  row={row}
                  expanded={expanded.has(row.id)}
                  onToggle={toggleExpanded}
                  onNavigate={handleNavigateToWorktree}
                />
              ))}
            </DataTableBody>
          </DataTableFrame>
        </div>
      )}

      {snapshot && (showAll || roots.length <= PREVIEW_COUNT) && (
        <Surface
          variant="section"
          boundary="table-row"
          className="shrink-0"
          data-testid="resource-diagnostics-popover-app-totals"
        >
          <div className="flex h-8 items-center text-xs fg-secondary">
            <Inline className="min-w-0 flex-1">
              <ResourceAppProcessesIcon size="sm" className="shrink-0" />
              <span className="truncate fg-primary">App processes</span>
            </Inline>
            <span className="w-14 shrink-0 text-right tabular-nums">
              {formatCpuPercent(appManagedTotals.cpuPercent)}%
              <span className="sr-only"> CPU</span>
            </span>
            <span className="w-22 shrink-0 text-right tabular-nums">
              {formatMemoryBytes(appManagedTotals.memoryRssBytes)}
              <span className="sr-only"> memory</span>
            </span>
          </div>
        </Surface>
      )}
      {roots.length > PREVIEW_COUNT && (
        <Surface
          variant="section"
          boundary="table-row"
          className="grid shrink-0"
        >
          <DisclosureToggle
            variant="row"
            open={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            <span className="flex h-8 items-center gap-2 fg-secondary">
              <DisclosureChevron
                direction={showAll ? 'up' : 'down'}
                size="sm"
                animated
              />
              <span className="group-hover:fg-primary">
                {showAll ? 'Show fewer' : `Show all ${roots.length} processes`}
              </span>
            </span>
          </DisclosureToggle>
        </Surface>
      )}
      {sleepPausedCount > 0 && (
        <div className="-mx-2 shrink-0 pb-1">
          <ListRow
            size="sm"
            icon={<SnoozeIcon size="sm" />}
            trailing={<ChevronRightIcon size="sm" />}
            aria-label={`Sleep paused · ${sleepPausedHolders(sleepPausedCount)}. Open performance settings`}
            data-testid="resource-diagnostics-popover-sleep-paused"
            onClick={handleOpenPerformanceSettings}
          >
            Sleep paused · {sleepPausedHolders(sleepPausedCount)}
          </ListRow>
        </div>
      )}
      <MemoryReportFooter onClose={onClose} />
    </div>
  );
}

function MemoryReportFooter({
  onClose,
}: {
  onClose: () => void;
}): JSX.Element | null {
  const [revealFailed, setRevealFailed] = useState(false);
  const enabled = useMemoryReportStore((state) => state.diagnosticsEnabled);
  const setEnabled = useMemoryReportStore(
    (state) => state.setDiagnosticsEnabled,
  );
  const lastReport = useMemoryReportStore((state) => state.lastReport);
  const setLastReport = useMemoryReportStore((state) => state.setLastReport);
  const reportBusy = useMemoryReportStore(
    (state) => state.checking || state.flow.phase !== 'idle',
  );
  const requestReport = useMemoryReportStore((state) => state.request);
  const revealReport = useMemoryReportStore((state) => state.reveal);

  useEffect(() => {
    let active = true;
    void (async (): Promise<void> => {
      try {
        const status = await window.api.memoryDiagnostics.getStatus();
        if (!active) return;
        setEnabled(status.enabled);
        setLastReport(status.lastReport);
      } catch {}
    })();
    return (): void => {
      active = false;
    };
  }, [setEnabled, setLastReport]);

  if (enabled !== true) return null;
  return (
    <Surface
      variant="popover-footer"
      boundary="top"
      padding="panel-heading"
      className="-mx-4 -mb-1 shrink-0"
      data-testid="resource-diagnostics-popover-memory-report"
    >
      <div className="flex flex-col gap-2">
        {revealFailed && (
          <ErrorBanner
            errorSource="memory-report-footer"
            className=""
            error="Couldn't open the folder"
          />
        )}
        <div className="flex items-center gap-2 text-xs fg-secondary">
          <span className="min-w-0 flex-1 truncate fg-primary">
            Memory report
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {lastReport ? (
              <Button
                size="compact"
                variant="secondary"
                data-testid="resource-diagnostics-popover-open-report"
                onClick={() => {
                  void revealReport(lastReport.reportId).then((revealed) => {
                    setRevealFailed(!revealed);
                  });
                }}
              >
                Open folder
              </Button>
            ) : null}
            <Button
              size="compact"
              variant="secondary"
              disabled={reportBusy}
              data-testid="resource-diagnostics-popover-create-report"
              aria-label="Create memory report"
              onClick={() => {
                onClose();
                void requestReport();
              }}
            >
              Create
            </Button>
          </span>
        </div>
      </div>
    </Surface>
  );
}

interface SortHeaderProps {
  label: string;
  column: ResourceDiagnosticsSortColumn;
  sort: ResourceDiagnosticsSortState;
  onClick: (column: ResourceDiagnosticsSortColumn) => void;
  align: 'start' | 'end';
  width?: string;
}

function SortHeader({
  label,
  column,
  sort,
  onClick,
  align,
  width,
}: SortHeaderProps): JSX.Element {
  return (
    <DataTableHeaderCell
      align={align === 'end' ? 'right' : 'left'}
      width={width}
      testId={`resource-diagnostics-popover-sort-${column}`}
      sort={{
        direction: sort.column === column ? sort.direction : null,
        onToggle: (): void => onClick(column),
      }}
    >
      {label}
    </DataTableHeaderCell>
  );
}

function ResourceRow({
  row,
  expanded,
  onToggle,
  onNavigate,
}: {
  row: FlattenedRow;
  expanded: boolean;
  onToggle: (rowId: string) => void;
  onNavigate: (target: WorktreeNavigationTarget) => void;
}): JSX.Element {
  const { process, groupLabel, secondaryText, depth, navigationTarget } = row;
  const displayLabel = getProcessDisplayLabel(process);
  const ProcessIcon = getProcessIcon(process);
  const details = `${groupLabel}${secondaryText ? ` · ${secondaryText}` : ''}`;
  const clickable = navigationTarget !== null;
  const handleClick = (): void => {
    if (navigationTarget) {
      onNavigate(navigationTarget);
    }
  };
  return (
    <DataTableRow
      data-testid={`resource-row-${process.id}`}
      onActivate={clickable ? handleClick : undefined}
      activateOnSpace
    >
      <DataTableCell overflow="truncate">
        <div
          className="flex min-w-0 items-center gap-2"
          style={{
            paddingLeft:
              Math.min(depth, TREE_INDENT_MAX_DEPTH) * TREE_INDENT_PX,
          }}
        >
          <ProcessIcon size="sm" className="shrink-0" />
          <Tooltip
            label={
              <span className="flex flex-col">
                <span>{displayLabel}</span>
                <span className="fg-secondary">{details}</span>
                {clickable ? (
                  <span className="fg-secondary">Open worktree</span>
                ) : null}
              </span>
            }
            delay="long"
            allowShrink
            className="min-w-0"
            contentClassName="max-w-80 whitespace-normal wrap-anywhere"
          >
            <div className="min-w-0 truncate">
              <span className="fg-primary">{displayLabel}</span>
              <span className="sr-only">, {details}</span>
            </div>
          </Tooltip>
          {row.hasChildren ? (
            <DisclosureToggle
              variant="tree"
              open={expanded}
              aria-label={`${expanded ? 'Collapse' : 'Expand'} ${displayLabel}`}
              data-testid={`resource-row-toggle-${process.id}`}
              onClick={(event): void => {
                event.stopPropagation();
                onToggle(row.id);
              }}
            >
              <DisclosureChevron
                direction={expanded ? 'down' : 'right'}
                size="xs"
                animated
              />
            </DisclosureToggle>
          ) : null}
        </div>
      </DataTableCell>
      <DataTableCell align="right">
        {formatCpuPercent(process.cpuPercent)}%
      </DataTableCell>
      <DataTableCell align="right">
        {formatMemoryBytes(process.memoryRssBytes)}
      </DataTableCell>
    </DataTableRow>
  );
}
