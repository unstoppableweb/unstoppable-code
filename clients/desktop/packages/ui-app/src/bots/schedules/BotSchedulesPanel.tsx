'use client';

/**
 * A custom Bot's Schedules tab (CAN-10489 slice 2, CAN-10510): the routines
 * that start this Bot on a schedule. Presentational: the host reads the
 * Bot's schedules into S1's rows (`botScheduleRows`) and carries out what the
 * person asks for. Nothing here reads, writes or keeps a schedule.
 *
 * Patterns it reuses, as the Triggers tab does:
 * - Each schedule is a settings row with its switch, as Bot settings'
 *   "Always allow Bot changes" (`SettingsRowsRow` + `ToggleSwitch`), and a
 *   ghost ⋯ menu as `DetailMoreMenu` draws it.
 * - A held schedule has no switch, only Review and turn on: turning it on
 *   stays in the editor, where the person reads the prompt.
 * - Delete, for a chat schedule only, asks first in a `ConfirmDialog`.
 * - Read-only (web Remote Control): a neutral notice says where to change
 *   them, and nothing offers an action.
 * - Times name the computer's zone (`timeZone`), never the viewer's, and the
 *   foot says which zone that is.
 */
import {
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  BotScheduleRow,
  BotScheduleStatus,
} from '@canopy/protocol/bots/bot-schedules';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import {
  ActionMenuRowStyle,
  Button,
  ConfirmDialog,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  Menu,
  MenuItem,
  MenuItemIcon,
  Notice,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
  Stack,
  ToggleSwitch,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  ScheduleIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  formatNextRun,
  formatOneTimeTrigger,
} from '../../workflows/workflow-time';
import { BOT_SCHEDULES_COPY as COPY } from '../bots-copy';
import { friendlyTimeZone } from './friendly-time-zone';

const MENU_GAP = 4;

/** What the host knows about the Bot's schedules, as the Portal read answers. */
export type BotSchedulesState =
  | { readonly status: 'loading' }
  | { readonly status: 'ok'; readonly rows: readonly BotScheduleRow[] }
  /** Bots are off on the computer that runs them. */
  | { readonly status: 'off' }
  /** The read failed; Retry reads again. */
  | { readonly status: 'unreadable' };

/** What the person can ask for in the desktop's tab. */
export interface BotScheduleActions {
  /** Pause or resume a row whose `switchable` is true. */
  readonly setEnabled: (id: string, enabled: boolean) => void;
  /** Review and turn on, for a held row: opens its editor. */
  readonly review: (id: string) => void;
  readonly edit: (id: string) => void;
  /** Delete a chat row, after the person confirmed it. */
  readonly remove: (id: string) => void;
  /** New schedule, for this Bot. */
  readonly create: () => void;
}

interface BotSchedulesPanelCommon {
  readonly schedules: BotSchedulesState;
  /** The IANA zone of the computer that runs the schedules. */
  readonly timeZone: string;
  /** One clock for every row's next and last run, ticked by the host. */
  readonly now: number;
  readonly onRetry: () => void;
  readonly testIdPrefix: string;
}

interface BotSchedulesPanelEdit extends BotSchedulesPanelCommon {
  readonly mode: 'edit';
  readonly actions: BotScheduleActions;
  /** Rows whose switch change is still being saved: their switch waits. */
  readonly pendingIds?: ReadonlySet<string>;
  /** Why the last change failed, as the app said it. */
  readonly failure?: string | null;
}

/** Shown but not changed here: there are no actions to offer. */
interface BotSchedulesPanelReadOnly extends BotSchedulesPanelCommon {
  readonly mode: 'read-only';
}

export type BotSchedulesPanelProps =
  | BotSchedulesPanelEdit
  | BotSchedulesPanelReadOnly;

/** Whether this browser can name times in `timeZone`. */
function knowsTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function BotSchedulesPanel(props: BotSchedulesPanelProps): JSX.Element {
  const { schedules, timeZone, now, onRetry } = props;
  const prefix = `${props.testIdPrefix}-schedules`;
  const edit = props.mode === 'edit' ? props : null;
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const rows = schedules.status === 'ok' ? schedules.rows : [];
  // Derived from what is listed now, so a schedule deleted elsewhere, or a
  // tab that turned read-only, drops its confirm without sending anything.
  const deleting =
    edit === null
      ? undefined
      : rows.find((row) => row.id === deletingId && row.kind === 'chat');
  if (deletingId !== null && deleting === undefined) setDeletingId(null);
  const zone = useMemo(
    () => (knowsTimeZone(timeZone) ? timeZone : null),
    [timeZone],
  );

  let body: ReactNode;
  switch (schedules.status) {
    case 'loading':
      body = (
        <DelayedLoadingPlaceholder>
          <Skeleton loading label={COPY.loading} testId={`${prefix}-skeleton`}>
            <div className="min-h-32" />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      );
      break;
    case 'off':
      body = (
        <Notice intent="neutral" data-testid={`${prefix}-off`}>
          {COPY.off}
        </Notice>
      );
      break;
    case 'unreadable':
      body = (
        <ErrorState
          space="panel"
          message={COPY.loadFailed}
          onRetry={onRetry}
          testId={`${prefix}-load-error`}
          retryTestId={`${prefix}-retry`}
        />
      );
      break;
    case 'ok':
      body =
        schedules.rows.length === 0 ? (
          // A third of the way down, with the time zone inside the centred
          // block (CAN-10616 P4/P5).
          <div className="flex min-h-64 flex-col items-center pb-8 pt-16">
            <EmptyState
              testId={`${prefix}-empty`}
              art={ScheduleIcon}
              title={COPY.emptyTitle}
              spacing="relaxed"
              subtitle={
                <Stack gap="tight" align="center">
                  {edit === null ? null : <span>{COPY.emptyBody}</span>}
                  <span
                    className="fg-tertiary"
                    data-testid={`${prefix}-time-zone`}
                  >
                    {COPY.timeZone(friendlyTimeZone(timeZone))}
                  </span>
                </Stack>
              }
              inset="none"
              action={
                edit === null ? undefined : (
                  <NewScheduleButton
                    onClick={edit.actions.create}
                    testId={`${prefix}-new`}
                  />
                )
              }
            />
          </div>
        ) : (
          <>
            {edit === null ? null : (
              <div className="flex justify-end">
                <NewScheduleButton
                  onClick={edit.actions.create}
                  testId={`${prefix}-new`}
                />
              </div>
            )}
            <SettingsRowsSection dataTestId={`${prefix}-section`}>
              {schedules.rows.map((row) => (
                <ScheduleRow
                  key={row.id}
                  row={row}
                  now={now}
                  zone={zone}
                  edit={edit}
                  onDelete={(): void => setDeletingId(row.id)}
                  prefix={prefix}
                />
              ))}
            </SettingsRowsSection>
          </>
        );
      break;
  }

  return (
    <div data-testid={`${prefix}-panel`}>
      <Stack gap="section">
        {edit === null ? (
          <Notice
            intent="neutral"
            title={COPY.readOnly.title}
            data-testid={`${prefix}-read-only`}
          >
            {COPY.readOnly.body}
          </Notice>
        ) : null}
        {edit?.failure === undefined || edit.failure === null ? null : (
          <Notice
            intent="attention"
            announcement="assertive"
            data-testid={`${prefix}-failure`}
          >
            {edit.failure}
          </Notice>
        )}
        {body}
        {schedules.status === 'ok' && schedules.rows.length > 0 ? (
          <p
            className="text-xs fg-tertiary"
            data-testid={`${prefix}-time-zone`}
          >
            {COPY.timeZone(friendlyTimeZone(timeZone))}
          </p>
        ) : null}
      </Stack>
      {edit === null || deleting === undefined ? null : (
        <ConfirmDialog
          title={COPY.deleteTitle}
          message={COPY.deleteBody}
          confirmLabel={COPY.delete}
          destructive
          focusCancel
          onConfirm={(): void => {
            setDeletingId(null);
            edit.actions.remove(deleting.id);
          }}
          onCancel={(): void => setDeletingId(null)}
          dataTestId={`${prefix}-delete-dialog`}
          confirmTestId={`${prefix}-delete-confirm`}
          cancelTestId={`${prefix}-delete-cancel`}
        />
      )}
    </div>
  );
}

function NewScheduleButton({
  onClick,
  testId,
}: {
  readonly onClick: () => void;
  readonly testId: string;
}): JSX.Element {
  return (
    <Button
      variant="secondary"
      size="compact"
      leadingIcon
      onClick={onClick}
      data-testid={testId}
    >
      <PlusIcon size={16} aria-hidden="true" />
      {COPY.newSchedule}
    </Button>
  );
}

function ScheduleRow({
  row,
  now,
  zone,
  edit,
  onDelete,
  prefix,
}: {
  readonly row: BotScheduleRow;
  readonly now: number;
  /** Null when this browser can't name times in the computer's zone. */
  readonly zone: string | null;
  readonly edit: BotSchedulesPanelEdit | null;
  readonly onDelete: () => void;
  readonly prefix: string;
}): JSX.Element {
  const lineId = useId();
  const id = `${prefix}-row-${row.id}`;
  const switched = edit !== null && row.switchable;
  const name = <span className={REPLAY_MASK_CLASS}>{row.name}</span>;
  return (
    <SettingsRowsRow
      label={name}
      description={
        <span id={lineId} className="flex flex-col">
          <span data-testid={`${id}-when`}>{whenLine(row, zone)}</span>
          <span data-testid={`${id}-status`}>
            {statusLine(row, now, zone, switched)}
          </span>
        </span>
      }
      control={
        edit === null ? undefined : (
          <span className="inline-flex items-center gap-2">
            {row.status.kind === 'held' ? (
              <Button
                variant="secondary"
                size="compact"
                onClick={(): void => edit.actions.review(row.id)}
                data-testid={`${id}-review`}
              >
                {COPY.reviewAndTurnOn}
              </Button>
            ) : switched ? (
              <ToggleSwitch
                label={row.name}
                describedBy={lineId}
                checked={isOn(row.status)}
                disabled={edit.pendingIds?.has(row.id) === true}
                onChange={(on): void => edit.actions.setEnabled(row.id, on)}
                dataTestId={`${id}-switch`}
              />
            ) : null}
            <ScheduleMenu
              row={row}
              actions={edit.actions}
              onDelete={onDelete}
              id={id}
            />
          </span>
        )
      }
      dataTestId={id}
    />
  );
}

function isOn(status: BotScheduleStatus): boolean {
  return status.kind === 'on' || status.kind === 'waiting-for-usage-limit';
}

/** When the schedule runs: words, the cron itself, or a one-time date. */
function whenLine(row: BotScheduleRow, zone: string | null): ReactNode {
  const described = describeSchedule(row.schedule);
  switch (described.kind) {
    case 'cron': {
      const cron = (
        <code className={`font-mono ${REPLAY_BLOCK_CLASS}`}>
          {described.expression}
        </code>
      );
      if (described.words === null) return cron;
      return described.showCron ? (
        <>
          {described.words} · {cron}
        </>
      ) : (
        described.words
      );
    }
    case 'once': {
      const at =
        zone === null
          ? ''
          : formatOneTimeTrigger(Date.parse(described.runAt), undefined, zone);
      return at === '' ? COPY.onceUnknownTime : COPY.once(at);
    }
    case 'unknown':
      return COPY.unknownSchedule;
  }
}

/** Whether it runs, why not, when next and how it last went. */
function statusLine(
  row: BotScheduleRow,
  now: number,
  zone: string | null,
  switched: boolean,
): string {
  const parts: string[] = [];
  const { status } = row;
  switch (status.kind) {
    case 'held':
      parts.push(COPY.statusOff, COPY.held[status.hold]);
      break;
    case 'off':
      parts.push(COPY.statusOff);
      if (status.reason !== undefined) parts.push(status.reason);
      break;
    case 'waiting-for-usage-limit':
      parts.push(COPY.waitingForUsageLimit);
      break;
    case 'on':
      if (!switched) parts.push(COPY.statusOn);
      break;
  }
  if (row.nextRunAt !== undefined && zone !== null) {
    const next = formatNextRun(Date.parse(row.nextRunAt), now, undefined, zone);
    if (next !== '') parts.push(COPY.next(next));
  }
  if (row.lastResult !== undefined) {
    const age = formatRelativeTime(row.lastResult.completedAt, now);
    parts.push(COPY.lastRun[row.lastResult.status](age));
  }
  return parts.join(' · ');
}

/** The row's ⋯: Edit, and Delete for a chat schedule. */
function ScheduleMenu({
  row,
  actions,
  onDelete,
  id,
}: {
  readonly row: BotScheduleRow;
  readonly actions: BotScheduleActions;
  readonly onDelete: () => void;
  readonly id: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const label = `${COPY.moreActions}: ${row.name}`;
  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <Tooltip label={COPY.moreActions}>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            data-testid={`${id}-more`}
            onClick={(): void => setOpen((current) => !current)}
          >
            <MoreHorizontalIcon size="sm" aria-hidden="true" />
          </Button>
        </Tooltip>
      </span>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={label}
        data-testid={`${id}-menu`}
        className="min-w-44 max-w-72"
      >
        <ActionMenuRowStyle>
          <MenuItem
            onClick={(): void => {
              setOpen(false);
              actions.edit(row.id);
            }}
            data-testid={`${id}-edit`}
          >
            <MenuItemIcon>
              <PencilIcon size="sm" aria-hidden="true" />
            </MenuItemIcon>
            {COPY.edit}
          </MenuItem>
          {row.kind === 'chat' ? (
            <MenuItem
              tone="destructive"
              onClick={(): void => {
                setOpen(false);
                onDelete();
              }}
              data-testid={`${id}-delete`}
            >
              <MenuItemIcon>
                <TrashIcon size="sm" aria-hidden="true" />
              </MenuItemIcon>
              {COPY.delete}
            </MenuItem>
          ) : null}
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
