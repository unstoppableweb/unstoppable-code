'use client';

import {
  CompositeListRow,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  ListRow,
  RailSectionHeader,
  StatusLabel,
  WorkEntryRow,
  WorktreeRow,
} from '@canopy/ui-shared/components';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import {
  groupSidebarActivity,
  sidebarActivityChatStatus,
  sidebarActivityCollapseKey,
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
  type SidebarActivityChatSummary,
  type SidebarActivityStandaloneChat,
  type SidebarActivityChatStatus,
  type SidebarActivitySection as ActivitySection,
  useSidebarActivityModeStore,
  useSidebarSections,
  type SidebarSectionsStore,
  type SidebarActivityEntry,
} from '@canopy/app-state';
import {
  deriveWorktreeUiStatus,
  type SnapshotWorktree,
} from './worktree-status';
import {
  isSidebarActivityAvailable,
  isSidebarActivityEntryMuted,
  type SidebarActivityHost,
  type SidebarActivityWorktreeStatus,
} from './sidebar-activity-host';
import { SidebarActivitySkeleton } from './SidebarProjectsSkeleton';
import {
  SIDEBAR_MORE_LEAD_SELECTOR,
  SIDEBAR_VIEWPORT_SELECTOR,
} from './sidebar/sidebar-surfaces';

const LEAD_MASK_EDGE_PX = 12;
const LEAD_MASK_START_VAR = '--sidebar-activity-mask-start';
const LEAD_MASK_END_VAR = '--sidebar-activity-mask-end';
const LEAD_MASK_IMAGE = `linear-gradient(to bottom, transparent var(${LEAD_MASK_START_VAR}), black var(${LEAD_MASK_END_VAR}))`;

function leadMaskRef(list: HTMLElement | null): (() => void) | undefined {
  const viewport = list?.closest<HTMLElement>(SIDEBAR_VIEWPORT_SELECTOR);
  const lead = viewport?.querySelector<HTMLElement>(SIDEBAR_MORE_LEAD_SELECTOR);
  if (
    !list ||
    !viewport ||
    !lead ||
    !(lead.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING)
  )
    return undefined;
  let leadStuckBottom = 0;
  let listContentTop = 0;
  const sync = (): void => {
    const { scrollTop } = viewport;
    const start =
      scrollTop > 0
        ? scrollTop + leadStuckBottom - listContentTop
        : -LEAD_MASK_EDGE_PX;
    list.style.setProperty(LEAD_MASK_START_VAR, `${start}px`);
    list.style.setProperty(LEAD_MASK_END_VAR, `${start + LEAD_MASK_EDGE_PX}px`);
  };
  const measure = (): void => {
    const stickyTop = Number.parseFloat(getComputedStyle(lead).top);
    leadStuckBottom =
      (Number.isFinite(stickyTop) ? stickyTop : 0) + lead.offsetHeight;
    listContentTop =
      list.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top -
      viewport.clientTop +
      viewport.scrollTop;
    sync();
  };
  measure();
  list.style.setProperty('mask-image', LEAD_MASK_IMAGE);
  list.style.setProperty('-webkit-mask-image', LEAD_MASK_IMAGE);
  viewport.addEventListener('scroll', sync, { passive: true });
  const observer =
    typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  for (const target of [viewport, viewport.firstElementChild, lead, list])
    if (target) observer?.observe(target);
  return () => {
    viewport.removeEventListener('scroll', sync);
    observer?.disconnect();
    for (const property of [
      'mask-image',
      '-webkit-mask-image',
      LEAD_MASK_START_VAR,
      LEAD_MASK_END_VAR,
    ])
      list.style.removeProperty(property);
  };
}

export function useSidebarActivityGate(
  host: SidebarActivityHost | undefined,
  capabilities: CanopyCapabilities,
): boolean {
  const enabled = useSidebarActivityModeStore((state) => state.enabled);
  const sessionKey = useSidebarActivityModeStore((state) => state.sessionKey);
  const disable = useSidebarActivityModeStore((state) => state.disable);
  const available = isSidebarActivityAvailable(capabilities, host);
  const hostSessionKey = host?.sessionKey;
  useEffect(() => {
    if (!enabled) return;
    if (!available || sessionKey !== hostSessionKey) disable();
  }, [available, disable, enabled, hostSessionKey, sessionKey]);
  return available && enabled && sessionKey === hostSessionKey;
}

interface SidebarActivityRowProps {
  readonly entry: SidebarActivityEntry;
  readonly index: number;
  readonly selected: boolean;
  readonly touch: boolean;
  readonly rowStatusPlacement: 'leading' | 'trailing';
  readonly pipelineStatus: SnapshotWorktree['pipelineStatus'];
  readonly onOpen: (entry: SidebarActivityEntry) => void;
}

const SidebarActivityRow = memo(function SidebarActivityRow({
  entry,
  index,
  selected,
  touch,
  rowStatusPlacement,
  pipelineStatus,
  onOpen,
}: SidebarActivityRowProps): JSX.Element {
  const testId = `sidebar-activity-row-${entry.chatId}`;
  const lastActivityAt = entry.recencyAt ?? undefined;
  const { status, unread } = entry;
  const working = status === 'working';
  const awaitingApproval = status === 'plan';
  if (entry.kind === 'standalone-chat') {
    return (
      <li data-activity-row-index={index} data-activity-key={entry.key}>
        <WorkEntryRow
          title={entry.title}
          testId={testId}
          entryId={entry.chatId}
          statusPlacement={rowStatusPlacement}
          attentionStatus={
            status === 'approval' || status === 'failed' || status === 'plan'
              ? status
              : undefined
          }
          hasUnread={unread}
          working={working}
          hasPendingQuestion={status === 'question'}
          selected={selected}
          touchTarget={touch}
          disableSelectedPin
          onOpen={() => onOpen(entry)}
        />
      </li>
    );
  }
  const compact = rowStatusPlacement === 'leading';
  const context = `${entry.branchLabel} · ${entry.repositoryName}`;
  const failure =
    status === 'failed' ? <StatusLabel>Failed</StatusLabel> : null;
  const open = (): void => onOpen(entry);
  return (
    <li data-activity-row-index={index} data-activity-key={entry.key}>
      <CompositeListRow
        presentation="sidebar-activity"
        aria-current={selected ? 'true' : undefined}
        data-testid={testId}
        onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>): void => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          open();
        }}
      >
        <WorktreeRow
          branchLabel={entry.title}
          branchName={compact ? context : undefined}
          worktreeIdSlot={
            compact ? (
              failure
            ) : failure ? (
              <>
                {failure} · {context}
              </>
            ) : (
              context
            )
          }
          compact={compact}
          statusModel={compact ? 'focused' : 'classic'}
          uiStatus={deriveWorktreeUiStatus({
            isStreaming: working,
            awaitingApproval,
            pipelineStatus,
            hasUnread: unread,
          })}
          isStreaming={working}
          awaitingApproval={awaitingApproval}
          hasPendingQuestion={status === 'question'}
          hasPendingToolApproval={status === 'approval'}
          pipelineStatus={pipelineStatus}
          textScale="sidebar"
          hasUnread={unread}
          selected={selected}
          lastActivityAt={lastActivityAt}
          touchTarget={touch}
          onClick={open}
        />
      </CompositeListRow>
    </li>
  );
});

const IDLE_PAGE_SIZE = 50;
const SECTION_LABELS = {
  attention: 'Needs your attention',
  unread: 'Unread',
  working: 'Working',
  idle: 'Idle',
} satisfies Record<ActivitySection, string>;

interface SidebarActivitySectionProps {
  readonly name: ActivitySection;
  readonly touch: boolean;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}

function SidebarActivitySection({
  name,
  touch,
  children,
  footer,
  expanded,
  onToggle,
}: SidebarActivitySectionProps): JSX.Element {
  const headingId = useId();
  const bodyId = useId();
  const label = SECTION_LABELS[name];
  return (
    <section
      aria-labelledby={headingId}
      data-testid={`sidebar-activity-section-${name}`}
      className="pt-3"
    >
      <RailSectionHeader
        kind="chats"
        label={label}
        sticky={false}
        expanded={expanded}
        touchTargets={touch}
        toggleProps={{
          id: headingId,
          'data-testid': `sidebar-activity-${name}-toggle`,
          'aria-controls': expanded ? bodyId : undefined,
          onClick: (event): void => {
            onToggle();
            if (event.detail > 0) event.currentTarget.blur();
          },
        }}
      />
      {expanded && (
        <div id={bodyId} className="flex flex-col gap-1 pt-px">
          <ul className="flex flex-col gap-px">{children}</ul>
          {footer}
        </div>
      )}
    </section>
  );
}

export interface SidebarActivityModeViewProps {
  readonly host: SidebarActivityHost;
  readonly sections: SidebarSectionsStore;
  readonly touch?: boolean;
  readonly rowStatusPlacement?: 'leading' | 'trailing';
  readonly liveSnapshot?: {
    readonly worktrees: readonly SnapshotWorktree[];
    readonly standaloneChats: readonly Partial<SidebarActivityStandaloneChat>[];
    readonly chatSummaries?: readonly Partial<SidebarActivityChatSummary>[];
  };
}

export function SidebarActivityModeView({
  host,
  sections,
  touch = false,
  rowStatusPlacement = 'trailing',
  liveSnapshot,
}: SidebarActivityModeViewProps): JSX.Element {
  const status = useSidebarActivityModeStore((state) => state.status);
  const snapshot = useSidebarActivityModeStore((state) => state.snapshot);
  const retry = useSidebarActivityModeStore((state) => state.retry);
  const collapsed = useSidebarSections(
    sections,
    (state) => state.rendered.collapsed,
  );
  const [idleVisible, setIdleVisible] = useState(IDLE_PAGE_SIZE);
  const worktrees = useMemo(() => {
    const trees = new Map<string, SidebarActivityWorktreeStatus>();
    for (const tree of host.refreshed?.worktrees ??
      liveSnapshot?.worktrees ??
      []) {
      const key = `${tree.workspaceLocalId}/${tree.localId}`;
      trees.set(
        key,
        tree.pipelineStatus !== 'running' &&
          host.unseenFailedWorktrees?.has(key)
          ? { ...tree, pipelineStatus: 'unseen-failure' }
          : tree,
      );
    }
    return trees;
  }, [
    liveSnapshot?.worktrees,
    host.refreshed?.worktrees,
    host.unseenFailedWorktrees,
  ]);
  const chats = useMemo(() => {
    const results = new Map<string, SidebarActivityChatStatus>();
    const unread = new Map<string, boolean>();
    for (const entry of snapshot ?? []) {
      if (
        entry.kind === 'standalone-chat' &&
        (entry.status === 'failed' || entry.status === 'question')
      )
        results.set(entry.key, entry.status);
    }
    for (const source of [
      host.refreshed,
      {
        chatSummaries: liveSnapshot?.chatSummaries,
        standaloneChats: liveSnapshot?.standaloneChats,
      },
    ]) {
      for (const chat of source?.chatSummaries ?? []) {
        if (
          chat.scope !== 'worktree' ||
          !chat.workspaceLocalId ||
          !chat.worktreeLocalId ||
          !chat.chatId
        )
          continue;
        const key = sidebarActivityWorktreeChatKey(
          chat.workspaceLocalId,
          chat.worktreeLocalId,
          chat.chatId,
        );
        results.set(key, sidebarActivityChatStatus(chat));
        if (source === host.refreshed && chat.hasUnread !== undefined)
          unread.set(key, chat.hasUnread);
      }
      for (const chat of source?.standaloneChats ?? []) {
        if (!chat.projectLocalId || !chat.localId) continue;
        const key = sidebarActivityStandaloneChatKey(
          chat.projectLocalId,
          chat.localId,
        );
        const status = sidebarActivityChatStatus(chat);
        const previous = results.get(key);
        if (previous === 'question' && chat.pendingQuestions === undefined)
          continue;
        if (status === 'idle' && !chat.lastTurnEnd && previous === 'failed')
          continue;
        results.set(key, status);
      }
    }
    return { status: results, unread };
  }, [
    liveSnapshot?.chatSummaries,
    liveSnapshot?.standaloneChats,
    host.refreshed,
    snapshot,
  ]);
  const groups = useMemo(() => {
    if (!snapshot) return null;
    return groupSidebarActivity(snapshot, {
      status: (entry) => {
        const live =
          host.liveChats?.get(entry.key) ?? chats.status.get(entry.key);
        const captured = live ?? entry.status;
        if (entry.kind !== 'worktree-chat' || !entry.onlyChat) return captured;
        const tree = worktrees.get(
          `${entry.workspaceLocalId}/${entry.worktreeLocalId}`,
        );
        const exact =
          live === undefined &&
          tree?.awaitingApproval === false &&
          (captured === 'approval' || captured === 'plan')
            ? 'idle'
            : captured;
        if (exact !== 'working' && exact !== 'idle') return exact;
        if (tree?.awaitingApproval || tree?.pipelineStatus === 'paused')
          return 'plan';
        if (tree?.pipelineStatus === 'unseen-failure') return 'failed';
        if (
          tree?.isStreaming ||
          (tree?.backgroundTasks ?? 0) > 0 ||
          tree?.isRunningRun ||
          tree?.pipelineStatus === 'running'
        )
          return 'working';
        if (live === undefined && tree?.isStreaming === false) return 'idle';
        return exact;
      },
      unread: (entry) => {
        const cold =
          entry.kind === 'worktree-chat' &&
          host.knownScopes?.has(
            `${entry.workspaceLocalId}/${entry.worktreeLocalId}`,
          ) === false;
        return (
          (cold
            ? (chats.unread.get(entry.key) ?? entry.unread)
            : host.unreadKeys.has(entry.key)) &&
          !isSidebarActivityEntryMuted(host, entry)
        );
      },
    });
  }, [snapshot, host, chats, worktrees]);
  const hostRef = useRef(host);
  hostRef.current = host;
  const onOpen = useCallback((entry: SidebarActivityEntry): void => {
    hostRef.current.onOpenChat(entry);
  }, []);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);
  useEffect(() => {
    const index = pendingFocusIndexRef.current;
    if (index === null) return;
    pendingFocusIndexRef.current = null;
    listRef.current
      ?.querySelector<HTMLElement>(
        `[data-testid="sidebar-activity-section-idle"] [data-activity-row-index="${index}"] [tabindex="0"]`,
      )
      ?.focus();
  }, [idleVisible]);

  if (status === 'loading' || status === 'idle') {
    return (
      <div data-testid="sidebar-activity-loading" className="pt-3">
        <DelayedLoadingPlaceholder>
          <SidebarActivitySkeleton rowStatusPlacement={rowStatusPlacement} />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }
  if (status === 'error' || groups === null) {
    return (
      <ErrorState
        space="panel"
        message="Couldn't load activity."
        onRetry={retry}
        testId="sidebar-activity-error"
        retryTestId="sidebar-activity-retry"
      />
    );
  }

  if (snapshot?.length === 0) {
    return (
      <EmptyState
        testId="sidebar-activity-empty"
        inset="none"
        tone="quiet"
        title="No activity"
        subtitle="Your chats will appear here."
      />
    );
  }
  const remaining = groups.idle.length - idleVisible;
  const section = (name: ActivitySection): JSX.Element | null => {
    const entries = groups[name];
    if (!entries.length) return null;
    const key = sidebarActivityCollapseKey(name, host.sessionKey);
    const expanded = !(collapsed[key] ?? name === 'idle');
    const visible = name === 'idle' ? entries.slice(0, idleVisible) : entries;
    return (
      <SidebarActivitySection
        name={name}
        touch={touch}
        expanded={expanded}
        onToggle={() => {
          void sections.setCollapsed(key, expanded);
        }}
        footer={
          name === 'idle' && remaining > 0 ? (
            <ListRow
              touchTarget={touch}
              onClick={() => {
                if (remaining <= IDLE_PAGE_SIZE)
                  pendingFocusIndexRef.current = idleVisible;
                setIdleVisible(idleVisible + IDLE_PAGE_SIZE);
              }}
              aria-label={`Show more idle chats (${remaining} remaining)`}
              data-testid="sidebar-activity-show-more"
            >
              Show more ({remaining})
            </ListRow>
          ) : null
        }
      >
        {expanded &&
          visible.map((entry, index) => (
            <SidebarActivityRow
              key={entry.key}
              entry={entry}
              index={index}
              selected={host.activeChatKey === entry.key}
              touch={touch}
              rowStatusPlacement={rowStatusPlacement}
              pipelineStatus={
                entry.kind === 'worktree-chat' && entry.onlyChat
                  ? worktrees.get(
                      `${entry.workspaceLocalId}/${entry.worktreeLocalId}`,
                    )?.pipelineStatus
                  : undefined
              }
              onOpen={onOpen}
            />
          ))}
      </SidebarActivitySection>
    );
  };
  return (
    <div data-testid="sidebar-activity" ref={leadMaskRef}>
      {section('attention')}
      {section('unread')}
      {section('working')}
      <div ref={listRef}>{section('idle')}</div>
    </div>
  );
}

export interface SidebarActivityModeSwitchProps {
  readonly host: SidebarActivityHost | undefined;
  readonly sections: SidebarSectionsStore;
  readonly capabilities: CanopyCapabilities;
  readonly touch?: boolean;
  readonly rowStatusPlacement?: SidebarActivityModeViewProps['rowStatusPlacement'];
  readonly liveSnapshot?: SidebarActivityModeViewProps['liveSnapshot'];
  readonly tree: ReactNode;
  readonly onModeChange?: () => void;
}

export function SidebarActivityModeSwitch({
  host,
  sections,
  capabilities,
  touch,
  rowStatusPlacement,
  liveSnapshot,
  tree,
  onModeChange,
}: SidebarActivityModeSwitchProps): JSX.Element {
  const active = useSidebarActivityGate(host, capabilities);
  const onModeChangeRef = useRef(onModeChange);
  onModeChangeRef.current = onModeChange;
  const previousRef = useRef(active);
  useEffect(() => {
    if (previousRef.current === active) return;
    previousRef.current = active;
    onModeChangeRef.current?.();
  }, [active]);
  return active && host !== undefined ? (
    <SidebarActivityModeView
      host={host}
      sections={sections}
      touch={touch}
      rowStatusPlacement={rowStatusPlacement}
      liveSnapshot={liveSnapshot}
    />
  ) : (
    <>{tree}</>
  );
}
