'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { WORKTREE_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import {
  ArchiveIcon,
  ArrowUpRight,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  HistoryIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  RefreshIcon,
  TrashIcon,
  TrashPermanentlyIcon,
} from '../icons/AppIcons';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import { Count } from '../primitives/Badge';
import { Button } from '../primitives/Button';
import { DelayedLoadingPlaceholder } from './DelayedLoadingPlaceholder';
import { MenuDivider, MenuItem, MenuItemIcon } from '../primitives/MenuItem';
import { MENU_GAP, Menu } from '../primitives/Menu';
import { Heading } from '../primitives/Heading';
import { PageColumn } from './PageColumn';
import { PageHeader } from '../primitives/PageHeader';
import { PageSearchField, PageSearchRow } from './PageSearchRow';
import { SearchEmptyState } from '../primitives/SearchField';
import { Skeleton } from '../primitives/Skeleton';
import { Stack } from '../primitives/Stack';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import { Surface } from '../primitives/Surface';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { TabBar } from '../primitives/TabBar';
import { Tooltip } from '../primitives/Tooltip';

export type MoreWorktreeState = 'earlier' | 'hidden' | 'archived' | 'deleted';

export type MoreWorktreeMenuIcon =
  | 'open'
  | 'pin'
  | 'rename'
  | 'done'
  | 'unhide'
  | 'restore'
  | 'archive'
  | 'delete'
  | 'delete-permanently';

export interface MoreWorktreeMenuAction {
  readonly id: string;
  readonly label: string;
  readonly icon: MoreWorktreeMenuIcon;
  readonly tone?: 'destructive';
  readonly disabled?: boolean;
  readonly separated?: boolean;
  readonly onSelect: () => void;
  readonly testId?: string;
}

export interface MoreWorktreePrimaryAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly unavailableReason?: string;
  readonly testId?: string;
}

export interface MoreWorktreeItem {
  readonly id: string;
  readonly state: MoreWorktreeState;
  readonly title: string;
  readonly branch?: string;
  readonly insertions?: number;
  readonly deletions?: number;
  readonly costLabel?: string;
  readonly sizeLabel?: string;
  readonly date: string;
  readonly restoreNote?: string;
  readonly note?: string;
  readonly running?: boolean;
  readonly progressLabel?: string;
  readonly primaryAction?: MoreWorktreePrimaryAction;
  readonly menuActions?: readonly MoreWorktreeMenuAction[];
  readonly testId?: string;
}

export type MoreWorktreesTab = 'all' | MoreWorktreeState;

export interface MoreWorktreesPageProps {
  readonly projectName: string;
  readonly unitLabelPlural?: string;
  readonly items: readonly MoreWorktreeItem[] | null;
  readonly actions?: ReactNode;
  readonly notices?: ReactNode;
  readonly emptyMessage?: string;
  readonly initialTab?: MoreWorktreesTab;
  readonly testIdPrefix?: string;
  readonly topBar?: ReactNode;
}

const SECTIONS: readonly {
  readonly state: MoreWorktreeState;
  readonly title: string;
}[] = [
  { state: 'earlier', title: 'Earlier' },
  { state: 'hidden', title: 'Hidden' },
  { state: 'archived', title: 'Archived' },
  { state: 'deleted', title: 'Deleted' },
];

const STATE_ICON = {
  earlier: HistoryIcon,
  hidden: EyeOffIcon,
  archived: ArchiveIcon,
  deleted: TrashIcon,
} as const;

const CARD_CONTAINER_CLASS_NAME = '@container/more-card';

const MENU_ICON = {
  open: ArrowUpRight,
  pin: PinIcon,
  rename: PencilIcon,
  done: CheckIcon,
  unhide: EyeIcon,
  restore: RefreshIcon,
  archive: ArchiveIcon,
  delete: TrashIcon,
  'delete-permanently': TrashPermanentlyIcon,
} as const;

function matches(item: MoreWorktreeItem, needle: string): boolean {
  if (needle === '') return true;
  return (
    item.title.toLowerCase().includes(needle) ||
    (item.branch?.toLowerCase().includes(needle) ?? false)
  );
}

export function MoreWorktreesPage({
  projectName,
  unitLabelPlural = WORKTREE_UNIT_LABEL_PLURAL,
  items,
  actions,
  notices,
  emptyMessage,
  initialTab = 'all',
  testIdPrefix = 'more-worktrees',
  topBar,
}: MoreWorktreesPageProps): JSX.Element {
  const [chosenTab, setTab] = useState<MoreWorktreesTab>(initialTab);
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const counts = useMemo(() => {
    const next = { earlier: 0, hidden: 0, archived: 0, deleted: 0 };
    for (const item of items ?? []) next[item.state] += 1;
    return next;
  }, [items]);
  const tab: MoreWorktreesTab =
    chosenTab === 'earlier' && counts.earlier === 0 ? 'all' : chosenTab;
  const total = items?.length ?? 0;
  const visible = (items ?? []).filter(
    (item) => (tab === 'all' || item.state === tab) && matches(item, needle),
  );
  return (
    <Surface variant="panel" extent="parent" className="flex min-h-0 flex-col">
      <OverlayScrollArea
        className="min-h-0 flex-1"
        viewportProps={{ 'data-testid': `${testIdPrefix}-page` }}
      >
        {topBar}
        <PageColumn width="content" as="main">
          <PageHeader
            title={
              projectName.toLowerCase() === unitLabelPlural.toLowerCase() ? (
                <>More {unitLabelPlural.toLowerCase()}</>
              ) : (
                <>
                  More <span className={REPLAY_MASK_CLASS}>{projectName}</span>{' '}
                  {unitLabelPlural.toLowerCase()}
                </>
              )
            }
            description={
              counts.earlier > 0
                ? `Earlier ${unitLabelPlural.toLowerCase()}, and ${unitLabelPlural.toLowerCase()} you hid, archived or deleted.`
                : `${unitLabelPlural} you hid, archived or deleted.`
            }
            {...(actions === undefined ? {} : { actions })}
            tabs={
              <TabBar<MoreWorktreesTab>
                label="Show"
                value={tab}
                onChange={setTab}
                items={[
                  { id: 'all', label: 'All', count: total },
                  ...(counts.earlier > 0
                    ? [
                        {
                          id: 'earlier' as const,
                          label: 'Earlier',
                          count: counts.earlier,
                        },
                      ]
                    : []),
                  { id: 'hidden', label: 'Hidden', count: counts.hidden },
                  { id: 'archived', label: 'Archived', count: counts.archived },
                  { id: 'deleted', label: 'Deleted', count: counts.deleted },
                ]}
              />
            }
          />
          <Stack gap="section">
            <PageSearchRow>
              <PageSearchField
                value={query}
                onValueChange={setQuery}
                placeholder="Search by name or branch"
                aria-label="Search by name or branch"
                data-testid={`${testIdPrefix}-search`}
              />
            </PageSearchRow>
            {notices}
            {items === null ? (
              <DelayedLoadingPlaceholder slowNote="Still loading…">
                <MoreWorktreesSkeleton testIdPrefix={testIdPrefix} />
              </DelayedLoadingPlaceholder>
            ) : total === 0 ? (
              <div
                className="py-6 text-center text-s fg-secondary"
                data-testid={`${testIdPrefix}-empty`}
              >
                {emptyMessage ??
                  `${unitLabelPlural} you hide, archive or delete show up here.`}
              </div>
            ) : visible.length === 0 && needle !== '' ? (
              <SearchEmptyState
                title={
                  <>
                    No {unitLabelPlural.toLowerCase()} match &ldquo;
                    {query.trim()}&rdquo;
                  </>
                }
                actionLabel="Clear search"
                onAction={(): void => setQuery('')}
                testId={`${testIdPrefix}-no-matches`}
                actionTestId={`${testIdPrefix}-clear-search`}
              />
            ) : visible.length === 0 ? (
              <div
                className="py-6 text-center text-s fg-secondary"
                data-testid={`${testIdPrefix}-no-matches`}
              >
                Nothing here
              </div>
            ) : (
              SECTIONS.map(({ state, title: sectionTitle }) => {
                const sectionItems = visible.filter(
                  (item) => item.state === state,
                );
                if (sectionItems.length === 0) return null;
                const reserveMenu = sectionItems.some(
                  (item) => (item.menuActions?.length ?? 0) > 0,
                );
                return (
                  <Stack
                    key={state}
                    gap="item"
                    as="section"
                    data-testid={`${testIdPrefix}-section-${state}`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Heading level={2} variant="section">
                        {sectionTitle}
                      </Heading>
                      <Count value={sectionItems.length} />
                    </span>
                    <Stack gap="inline">
                      {sectionItems.map((item) => (
                        <MoreWorktreeCard
                          key={item.id}
                          item={item}
                          reserveMenu={reserveMenu}
                          testIdPrefix={testIdPrefix}
                        />
                      ))}
                    </Stack>
                  </Stack>
                );
              })
            )}
          </Stack>
        </PageColumn>
      </OverlayScrollArea>
    </Surface>
  );
}

function MoreWorktreeCard({
  item,
  reserveMenu = false,
  testIdPrefix,
}: {
  readonly item: MoreWorktreeItem;
  readonly reserveMenu?: boolean;
  readonly testIdPrefix: string;
}): JSX.Element {
  const Icon = STATE_ICON[item.state];
  const insertions = item.insertions ?? 0;
  const deletions = item.deletions ?? 0;
  const hasChanges = insertions > 0 || deletions > 0;
  const busy = item.progressLabel !== undefined;
  const cardRef = useRef<HTMLElement>(null);
  const focusInsideRef = useRef(false);
  useEffect(() => {
    const active = document.activeElement;
    if (
      busy &&
      focusInsideRef.current &&
      (active === null || active === document.body)
    ) {
      cardRef.current?.focus();
    }
  }, [busy]);
  return (
    <Surface
      ref={cardRef}
      variant="base"
      corner="16"
      padding="compact"
      tabIndex={-1}
      focusRing
      onFocus={(): void => {
        focusInsideRef.current = true;
      }}
      onBlur={(event): void => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) {
          focusInsideRef.current = false;
        }
      }}
      data-testid={item.testId ?? `${testIdPrefix}-item-${item.id}`}
      data-state={item.state}
      aria-busy={busy ? true : undefined}
      className={CARD_CONTAINER_CLASS_NAME}
    >
      <div className="flex items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center">
          <Icon
            size="md"
            exactSize
            aria-hidden="true"
            className={
              item.state === 'deleted' ? 'fg-destructive' : 'fg-secondary'
            }
          />
        </span>
        <Stack gap="tight" className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center text-s fg-primary">
            <span
              className={`truncate ${REPLAY_MASK_CLASS}`}
              title={item.title}
            >
              {item.title}
            </span>
          </span>
          {(item.branch !== undefined ||
            hasChanges ||
            item.costLabel !== undefined ||
            item.sizeLabel !== undefined ||
            item.note !== undefined) && (
            <span className="flex min-w-0 items-center gap-1.5 text-xs fg-tertiary">
              {item.branch !== undefined && (
                <span
                  className={`truncate ${REPLAY_MASK_CLASS} ${item.running === true ? 'canopy-text-shimmer' : ''}`}
                  title={item.branch}
                >
                  {item.branch}
                </span>
              )}
              {hasChanges && (
                <span className="inline-flex shrink-0 gap-1.5 tabular-nums">
                  <span className="fg-success">+{insertions}</span>
                  <span className="fg-destructive">−{deletions}</span>
                </span>
              )}
              {item.costLabel !== undefined && (
                <span
                  className="shrink-0 tabular-nums"
                  data-testid={`${testIdPrefix}-cost-${item.id}`}
                >
                  <span className="sr-only">Cost </span>
                  {item.costLabel}
                </span>
              )}
              {item.sizeLabel !== undefined && (
                <span
                  className="shrink-0 tabular-nums"
                  title="Measured footprint; retained Git objects may be shared"
                  data-testid={`${testIdPrefix}-size-${item.id}`}
                >
                  <span className="sr-only">Disk usage </span>
                  {item.sizeLabel}
                </span>
              )}
              {item.note !== undefined && (
                <span className="truncate" title={item.note}>
                  {item.note}
                </span>
              )}
            </span>
          )}
          <span className="flex min-w-0 items-center gap-1.5 text-xs tabular-nums fg-tertiary @min-[30rem]/more-card:hidden">
            <span className="shrink-0">{item.date}</span>
            {item.restoreNote !== undefined && (
              <span className="truncate" title={item.restoreNote}>
                {item.restoreNote}
              </span>
            )}
          </span>
        </Stack>
        <span className="flex shrink-0 items-center gap-5">
          <span className="hidden flex-col items-end gap-0.5 text-xs tabular-nums fg-tertiary @min-[30rem]/more-card:flex">
            <span>{item.date}</span>
            {item.restoreNote !== undefined && <span>{item.restoreNote}</span>}
          </span>
          <span
            role="status"
            className={
              busy ? 'w-28 text-right text-xs fg-secondary' : 'sr-only'
            }
          >
            {item.progressLabel}
          </span>
          {busy ? null : (
            <MoreWorktreeActions
              item={item}
              reserveMenu={reserveMenu}
              testIdPrefix={testIdPrefix}
            />
          )}
        </span>
      </div>
    </Surface>
  );
}

function MoreWorktreeActions({
  item,
  reserveMenu,
  testIdPrefix,
}: {
  readonly item: MoreWorktreeItem;
  readonly reserveMenu: boolean;
  readonly testIdPrefix: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const triggerId = useId();
  const menuActions = item.menuActions ?? [];
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="flex w-18 shrink-0">
        {item.primaryAction !== undefined && (
          <PrimaryAction
            action={item.primaryAction}
            testId={
              item.primaryAction.testId ?? `${testIdPrefix}-primary-${item.id}`
            }
          />
        )}
      </span>
      {menuActions.length > 0 ? (
        <>
          <span className={`flex ${REPLAY_MASK_CLASS}`}>
            <Button
              ref={triggerRef}
              id={triggerId}
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={`More actions for ${item.title}`}
              aria-haspopup="menu"
              aria-expanded={open}
              data-testid={`${testIdPrefix}-actions-${item.id}`}
              onClick={(): void => setOpen((value) => !value)}
            >
              <MoreHorizontalIcon size="md" exactSize aria-hidden="true" />
            </Button>
          </span>
          <Menu
            open={open}
            onOpenChange={setOpen}
            anchorRef={triggerRef}
            placement="bottom-right"
            gap={MENU_GAP}
            interaction="menu"
            aria-labelledby={triggerId}
            className="w-48"
          >
            <ActionMenuRowStyle>
              {menuActions.map((action) => {
                const ActionIcon = MENU_ICON[action.icon];
                return [
                  action.separated === true ? (
                    <MenuDivider key={`${action.id}-divider`} />
                  ) : null,
                  <MenuItem
                    key={action.id}
                    {...(action.tone === undefined
                      ? {}
                      : { tone: action.tone })}
                    disabled={action.disabled}
                    data-testid={action.testId}
                    onClick={(): void => {
                      setOpen(false);
                      action.onSelect();
                    }}
                  >
                    <MenuItemIcon>
                      <ActionIcon />
                    </MenuItemIcon>
                    {action.label}
                  </MenuItem>,
                ];
              })}
            </ActionMenuRowStyle>
          </Menu>
        </>
      ) : reserveMenu ? (
        <span className="size-7 shrink-0" aria-hidden="true" />
      ) : null}
    </div>
  );
}

function PrimaryAction({
  action,
  testId,
}: {
  readonly action: MoreWorktreePrimaryAction;
  readonly testId: string;
}): JSX.Element {
  const unavailable = action.unavailableReason !== undefined;
  const button = (
    <Button
      variant="secondary"
      size="compact"
      className="flex-1"
      onClick={action.onClick}
      disabled={unavailable ? undefined : action.disabled}
      aria-disabled={unavailable ? true : undefined}
      data-testid={testId}
    >
      {action.label}
    </Button>
  );
  if (action.unavailableReason === undefined) return button;
  return <Tooltip label={action.unavailableReason}>{button}</Tooltip>;
}

const SAMPLE_ITEMS: readonly MoreWorktreeItem[] = [
  {
    id: 'sample-1',
    state: 'hidden',
    title: 'Fix the checkout retry',
    branch: 'checkout-retry',
    date: 'Jan 4',
  },
  {
    id: 'sample-2',
    state: 'archived',
    title: 'Update the docs sidebar',
    branch: 'docs-sidebar',
    date: 'Jan 2',
  },
  {
    id: 'sample-3',
    state: 'deleted',
    title: 'Add release notes',
    branch: 'release-notes',
    date: 'Dec 30',
  },
];

function MoreWorktreesSkeleton({
  testIdPrefix,
}: {
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading worktrees"
      testId={`${testIdPrefix}-loading`}
    >
      <Stack gap="inline">
        {SAMPLE_ITEMS.map((item) => (
          <MoreWorktreeCard
            key={item.id}
            item={item}
            testIdPrefix={`${testIdPrefix}-sample`}
          />
        ))}
      </Stack>
    </Skeleton>
  );
}
