'use client';

import { Fragment, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  botScheduleIsOn,
  type BotScheduleRow,
} from '@canopy/protocol/bots/bot-schedules';
import {
  BOT_TRIGGER_EVENT_KINDS,
  botTriggerEventChange,
  type BotTriggerChange,
  type BotTriggerSource,
  type BotTriggersShown,
} from '@canopy/protocol/bots/bot-triggers';
import {
  Button,
  ConfirmDialog,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  Heading,
  Menu,
  MenuItem,
  StatusLabel,
  ToggleSwitch,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  PencilIcon,
  PlusIcon,
  TimeFliesIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { formatNextRun } from '../../workflows/workflow-time';
import {
  WorkflowsRowMenu,
  type WorkflowsRowMenuItem,
} from '../../workflows/workflows-controls';
import { BotSourceLogo } from '../bot-starts-when';
import { BOT_SCHEDULES_COPY, BOT_TRIGGERS_COPY } from '../bots-copy';
import { friendlyTimeZone } from '../schedules/friendly-time-zone';
import { SOURCE_GLYPHS } from './BotTriggersPanel';
import {
  BOTS_ICON_BOX_CLASS,
  BOTS_TABLE_CELL_CLASS,
  BOTS_TABLE_MUTED_LINE_CLASS,
} from '../bots-table-rhythm';

export type BotTriggerKind =
  | 'schedule'
  | 'github'
  | 'linear'
  | 'gmail'
  | 'webhook'
  | 'telegram';

export const BOT_TRIGGERS_TABLE_COPY = {
  title: 'Triggers',
  newTrigger: 'New trigger',
  trigger: 'Trigger',
  on: 'On',
  message: 'You message me',
  messageDetail: 'Always on',
  schedule: 'Schedule',
  actions: 'Actions',
  moreActions: (name: string): string => `More actions for ${name}`,
  turn: (name: string): string => `${name} on`,
  edit: 'Edit',
  delete: 'Delete',
  deleteTitle: (name: string): string => `Delete “${name}”?`,
  deleteBody: 'It stops starting this Bot.',
} as const;

function deleteConfirm(name: string): {
  readonly title: string;
  readonly body: string;
} {
  return {
    title: BOT_TRIGGERS_TABLE_COPY.deleteTitle(name),
    body: BOT_TRIGGERS_TABLE_COPY.deleteBody,
  };
}

export interface BotTriggerRow {
  readonly id: string;
  readonly kind: BotTriggerKind | null;
  readonly icon: ReactNode;
  readonly title: string;
  readonly detail: ReactNode;
  readonly masked?: boolean;
  readonly name: string;
  readonly on?: boolean;
  readonly alwaysOn?: boolean;
  readonly onToggle?: (on: boolean) => void;
  readonly busy?: boolean;
  readonly onEdit?: () => void;
  readonly onDelete?: () => void;
  readonly confirmDelete?: { readonly title: string; readonly body: string };
}

function scheduleWords(row: BotScheduleRow): string | null {
  const described = describeSchedule(row.schedule);
  if (described.kind === 'cron') return described.words ?? described.expression;
  return null;
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return '';
  }
}

function eventLabel(kind: string): string {
  const labels: Readonly<Record<string, string>> = BOT_TRIGGERS_COPY.events;
  return labels[kind] ?? kind;
}

const SOURCE_ORDER: readonly BotTriggerSource[] = [
  'github',
  'linear',
  'gmail',
  'webhook',
];

export function botTriggerRows(input: {
  readonly schedules: readonly BotScheduleRow[] | null;
  readonly timeZone: string;
  readonly now: number;
  readonly scheduleActions?: {
    readonly setEnabled: (id: string, enabled: boolean) => void;
    readonly edit: (id: string) => void;
    readonly remove: (id: string) => void;
  };
  readonly pendingScheduleIds?: ReadonlySet<string>;
  readonly triggers: BotTriggersShown | null;
  readonly onTriggerChange?: (change: BotTriggerChange) => void;
  readonly onDeleteEvent?: (source: BotTriggerSource, kind: string) => void;
  readonly shownIds?: ReadonlySet<string>;
  readonly onEditEvent?: (source: BotTriggerSource, kind: string) => void;
  readonly repositories: readonly string[];
  readonly answersTelegram: boolean;
  readonly onTelegram?: (on: boolean) => void;
  readonly onDeleteTelegram?: () => void;
}): BotTriggerRow[] {
  const rows: BotTriggerRow[] = [
    {
      id: 'message',
      kind: null,
      icon: <ChatIcon size="sm" aria-hidden />,
      title: BOT_TRIGGERS_TABLE_COPY.message,
      name: BOT_TRIGGERS_TABLE_COPY.message,
      detail: BOT_TRIGGERS_TABLE_COPY.messageDetail,
      on: true,
      alwaysOn: true,
    },
  ];
  const foreignZone =
    input.timeZone !== '' && input.timeZone !== localTimeZone()
      ? friendlyTimeZone(input.timeZone)
      : null;
  const actions = input.scheduleActions;
  for (const schedule of input.schedules ?? []) {
    const next =
      schedule.nextRunAt === undefined
        ? ''
        : formatNextRun(Date.parse(schedule.nextRunAt), input.now);
    const detail = [
      schedule.name,
      schedule.status.kind === 'waiting-for-credits' ? (
        <StatusLabel key="credits" tone="attention">
          {BOT_SCHEDULES_COPY.waitingForCredits}
        </StatusLabel>
      ) : null,
      next === '' ? null : BOT_SCHEDULES_COPY.next(next),
      foreignZone,
    ]
      .filter((part): part is NonNullable<typeof part> => part !== null)
      .flatMap((part, index) =>
        index === 0
          ? [part]
          : [<Fragment key={`sep-${String(index)}`}> · </Fragment>, part],
      );
    const words = scheduleWords(schedule);
    rows.push({
      id: `schedule-${schedule.id}`,
      kind: 'schedule',
      icon: <TimeFliesIcon size="sm" aria-hidden />,
      title: words ?? schedule.name,
      name: words ?? BOT_TRIGGERS_TABLE_COPY.schedule,
      detail,
      masked: true,
      on: botScheduleIsOn(schedule.status),
      busy: input.pendingScheduleIds?.has(schedule.id) === true,
      ...(actions === undefined
        ? {}
        : {
            ...(schedule.switchable
              ? {
                  onToggle: (next: boolean): void =>
                    actions.setEnabled(schedule.id, next),
                }
              : {}),
            onEdit: (): void => actions.edit(schedule.id),
            ...(schedule.kind === 'chat'
              ? {
                  onDelete: (): void => actions.remove(schedule.id),
                  confirmDelete: {
                    title:
                      words === null
                        ? BOT_SCHEDULES_COPY.deleteTitle
                        : BOT_TRIGGERS_TABLE_COPY.deleteTitle(words),
                    body: BOT_SCHEDULES_COPY.deleteBody,
                  },
                }
              : {}),
          }),
    });
  }
  const triggers = input.triggers;
  const write = input.onTriggerChange;
  if (triggers !== null)
    for (const source of SOURCE_ORDER) {
      const settings = triggers[source];
      if (settings === null || settings === undefined) continue;
      const events: Readonly<Record<string, boolean>> = settings.events;
      for (const kind of BOT_TRIGGER_EVENT_KINDS[source]) {
        const id = `${source}-${kind}`;
        const on = events[kind] === true;
        if (!on && input.shownIds?.has(id) !== true) continue;
        const repos = source === 'github' && input.repositories.length > 0;
        const set = (next: boolean): void => {
          const change = botTriggerEventChange(source, kind, next);
          if (change !== null && write !== undefined) write(change);
        };
        const edit = input.onEditEvent;
        const remove = input.onDeleteEvent;
        const title = eventLabel(kind);
        rows.push({
          id,
          kind: source,
          icon: <BotSourceLogo source={source} />,
          title,
          name: title,
          detail: repos
            ? input.repositories.join(', ')
            : BOT_TRIGGERS_COPY.sources[source],
          masked: repos,
          on,
          ...(write === undefined ? {} : { onToggle: set }),
          ...(remove === undefined
            ? {}
            : {
                onDelete: (): void => remove(source, kind),
                confirmDelete: deleteConfirm(title),
              }),
          ...(edit === undefined || source === 'github'
            ? {}
            : { onEdit: (): void => edit(source, kind) }),
        });
      }
    }
  if (input.answersTelegram || input.shownIds?.has('telegram') === true) {
    const set = input.onTelegram;
    rows.push({
      id: 'telegram',
      kind: 'telegram',
      icon: <BotSourceLogo source="telegram" />,
      title: BOT_TRIGGERS_COPY.telegram.answer,
      name: BOT_TRIGGERS_COPY.telegram.answer,
      detail: BOT_TRIGGERS_COPY.telegram.tab,
      on: input.answersTelegram,
      ...(set === undefined
        ? {}
        : {
            onToggle: set,
            onDelete: input.onDeleteTelegram ?? ((): void => set(false)),
            confirmDelete: deleteConfirm(BOT_TRIGGERS_COPY.telegram.answer),
          }),
    });
  }
  return rows;
}

const NEW_KINDS: readonly Exclude<BotTriggerKind, 'telegram'>[] = [
  'schedule',
  'github',
  'linear',
  'gmail',
  'webhook',
];

function kindIcon(kind: BotTriggerKind): JSX.Element {
  const Icon = kind === 'schedule' ? TimeFliesIcon : SOURCE_GLYPHS[kind];
  return <Icon size="sm" aria-hidden />;
}

export function botTriggerKindName(kind: BotTriggerKind): string {
  if (kind === 'schedule') return BOT_TRIGGERS_TABLE_COPY.schedule;
  if (kind === 'telegram') return BOT_TRIGGERS_COPY.telegram.tab;
  return BOT_TRIGGERS_COPY.sources[kind];
}

function NewTriggerButton({
  kinds,
  onNew,
  testId,
}: {
  readonly kinds: readonly BotTriggerKind[];
  readonly onNew: (kind: BotTriggerKind) => void;
  readonly testId: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={ref}
        type="button"
        variant="secondary"
        size="compact"
        leadingIcon
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(): void => setOpen((value) => !value)}
        data-testid={testId}
      >
        <PlusIcon size={16} aria-hidden="true" />
        {BOT_TRIGGERS_TABLE_COPY.newTrigger}
      </Button>
      <Menu
        id={`${testId}-menu`}
        open={open}
        onOpenChange={setOpen}
        anchorRef={ref}
        placement="bottom-right"
        aria-label={BOT_TRIGGERS_TABLE_COPY.newTrigger}
        data-testid={`${testId}-menu`}
        className="min-w-40"
      >
        {kinds.map((kind) => (
          <MenuItem
            key={kind}
            data-testid={`${testId}-${kind}`}
            onClick={(): void => {
              setOpen(false);
              onNew(kind);
            }}
          >
            <span className="inline-flex items-center gap-2">
              <span className="inline-flex fg-tertiary">{kindIcon(kind)}</span>
              {botTriggerKindName(kind)}
            </span>
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

export function BotTriggersTable({
  rows,
  newKinds = NEW_KINDS,
  onNew,
  testIdPrefix,
}: {
  readonly rows: readonly BotTriggerRow[];
  readonly newKinds?: readonly BotTriggerKind[];
  readonly onNew?: (kind: BotTriggerKind) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const prefix = `${testIdPrefix}-triggers-table`;
  const [deleting, setDeleting] = useState<BotTriggerRow | null>(null);
  return (
    <div className="flex flex-col gap-3" data-testid={prefix}>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <Heading level={3} variant="label">
          {BOT_TRIGGERS_TABLE_COPY.title}
        </Heading>
        {onNew === undefined || newKinds.length === 0 ? null : (
          <NewTriggerButton
            kinds={newKinds}
            onNew={onNew}
            testId={`${prefix}-new`}
          />
        )}
      </div>
      <DataTableFrame
        appearance="plain"
        layout="fixed"
        testId={`${prefix}-frame`}
      >
        <DataTableHead>
          <DataTableHeaderCell>
            {BOT_TRIGGERS_TABLE_COPY.trigger}
          </DataTableHeaderCell>
          <DataTableHeaderCell width="4rem" align="right">
            {BOT_TRIGGERS_TABLE_COPY.on}
          </DataTableHeaderCell>
          <DataTableHeaderCell width="2.5rem" labelHidden>
            {BOT_TRIGGERS_TABLE_COPY.actions}
          </DataTableHeaderCell>
        </DataTableHead>
        <DataTableBody>
          {rows.map((row) => {
            const items: WorkflowsRowMenuItem[] = [
              ...(row.onEdit === undefined
                ? []
                : [
                    {
                      id: 'edit',
                      label: BOT_TRIGGERS_TABLE_COPY.edit,
                      icon: <PencilIcon size="sm" aria-hidden />,
                      onSelect: row.onEdit,
                    },
                  ]),
              ...(row.onDelete === undefined
                ? []
                : [
                    {
                      id: 'delete',
                      label: BOT_TRIGGERS_TABLE_COPY.delete,
                      icon: <TrashIcon size="sm" aria-hidden />,
                      destructive: true,
                      onSelect: (): void => {
                        if (row.confirmDelete === undefined) row.onDelete?.();
                        else setDeleting(row);
                      },
                    },
                  ]),
            ];
            return (
              <DataTableRow
                key={row.id}
                verticalAlign="top"
                data-testid={`${prefix}-row-${row.id}`}
              >
                <DataTableCell rowHeader overflow="wrap">
                  <span
                    className={`flex min-w-0 items-start gap-2.5 ${BOTS_TABLE_CELL_CLASS}`}
                  >
                    <span className={`mt-0.5 ${BOTS_ICON_BOX_CLASS}`}>
                      {row.icon}
                    </span>
                    <span
                      className={`flex min-w-0 flex-col ${row.masked === true ? REPLAY_MASK_CLASS : ''}`}
                    >
                      <span className="truncate text-s leading-5 fg-primary">
                        {row.title}
                      </span>
                      <span className={BOTS_TABLE_MUTED_LINE_CLASS}>
                        {row.detail}
                      </span>
                    </span>
                  </span>
                </DataTableCell>
                <DataTableCell align="right" overflow="nowrap">
                  <span
                    className={`box-content flex h-5 items-center justify-end ${BOTS_TABLE_CELL_CLASS}`}
                  >
                    {row.on === undefined ? null : row.alwaysOn === true ? (
                      <Tooltip label={BOT_TRIGGERS_TABLE_COPY.messageDetail}>
                        <span className="inline-flex">
                          <ToggleSwitch
                            checked
                            disabled
                            size="sm"
                            label={BOT_TRIGGERS_TABLE_COPY.turn(row.name)}
                            onChange={(): void => undefined}
                            dataTestId={`${prefix}-row-${row.id}-switch`}
                          />
                        </span>
                      </Tooltip>
                    ) : row.onToggle === undefined ? null : (
                      <ToggleSwitch
                        checked={row.on}
                        size="sm"
                        busy={row.busy === true}
                        label={BOT_TRIGGERS_TABLE_COPY.turn(row.name)}
                        onChange={row.onToggle}
                        dataTestId={`${prefix}-row-${row.id}-switch`}
                      />
                    )}
                  </span>
                </DataTableCell>
                <DataTableCell overflow="nowrap" align="right">
                  <span
                    className={`box-content flex h-5 items-center justify-end ${BOTS_TABLE_CELL_CLASS}`}
                  >
                    {items.length === 0 ? null : (
                      <WorkflowsRowMenu
                        label={BOT_TRIGGERS_TABLE_COPY.moreActions(row.name)}
                        items={items}
                        testId={`${prefix}-row-${row.id}-menu`}
                      />
                    )}
                  </span>
                </DataTableCell>
              </DataTableRow>
            );
          })}
        </DataTableBody>
      </DataTableFrame>
      {deleting === null || deleting.confirmDelete === undefined ? null : (
        <ConfirmDialog
          title={deleting.confirmDelete.title}
          message={deleting.confirmDelete.body}
          confirmLabel={BOT_TRIGGERS_TABLE_COPY.delete}
          destructive
          focusCancel
          onConfirm={(): void => {
            const row = deleting;
            setDeleting(null);
            row.onDelete?.();
          }}
          onCancel={(): void => setDeleting(null)}
          dataTestId={`${prefix}-delete-dialog`}
        />
      )}
    </div>
  );
}
