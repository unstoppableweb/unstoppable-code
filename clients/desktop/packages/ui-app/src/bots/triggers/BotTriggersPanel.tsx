'use client';

/**
 * A custom Bot's Triggers tab (CAN-10216): what starts the Bot from Linear,
 * GitHub or a webhook. Presentational: the host reads and saves the Bot's
 * triggers and passes each change on.
 *
 * Patterns it reuses:
 * - One tab per source, navigation only: `SegmentedControl` with
 *   `semantics="tabs"`, as Settings → Memory's mode switch.
 * - A source not set up is a small `EmptyState`: one line, one button.
 * - Each event is a settings toggle row with one muted line, as Bot
 *   settings' "Always allow Bot changes" (`SettingsRowsRow` + `ToggleSwitch`).
 * - Text to type or apply elsewhere is a shared `Chip`: click to copy.
 * - The webhook's URL comes with the webhook itself (CAN-9823 S3); until
 *   then its row says it is available soon.
 * - Source actions sit in one ghost ⋯ menu, as `DetailMoreMenu` draws it.
 */
import {
  Fragment,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  BOT_TRIGGER_EVENT_KINDS,
  BOT_TRIGGER_SOURCES,
  botTriggerEventChange,
  botTriggerSlug,
  defaultBotTriggerLabel,
  type BotTriggerChange,
  type BotTriggerEventKind,
  type BotTriggerSettings,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';
import {
  ActionMenuRowStyle,
  Button,
  Chip,
  ConfirmDialog,
  CopyStatusRegion,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  Notice,
  SegmentedControl,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
  Stack,
  ToggleSwitch,
  Tooltip,
  useAnnouncedCopy,
} from '@canopy/ui-shared/components';
import {
  CheckIcon,
  GitHubIcon,
  HookIcon,
  LabelIcon,
  LinearIcon,
  MoreHorizontalIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_TRIGGERS_COPY as COPY } from '../bots-copy';
import {
  readLastTriggersTab,
  rememberTriggersTab,
} from './triggers-tab-memory';

const MENU_GAP = 4;

export interface BotTriggersPanelProps {
  readonly botId: string;
  readonly botName: string;
  /** The stored triggers; `null` while they are read or after a failed read. */
  readonly triggers: BotTriggerSettings | null;
  readonly loadFailed: boolean;
  /** Why the last change wasn't saved; the host reads the stored value again. */
  readonly failure: BotsWriteFailureReason | null;
  readonly onRetry: () => void;
  readonly onChange: (change: BotTriggerChange) => void;
  /** Whether the Bot has pinned projects: where GitHub events come from. */
  readonly hasPinnedProjects: boolean;
  /**
   * The pinned projects' names, or none when the host can't name every one
   * (the lines then say "its pinned projects").
   */
  readonly repositories: readonly string[];
  /** The Linear app's user in a workspace: the brand's short name. */
  readonly linearAppUser: string;
  /**
   * Labels Change label offers besides the Bot's default and its current
   * one (the Linear workspace's, once Linear is connected).
   */
  readonly linearLabels?: readonly string[];
  readonly testIdPrefix: string;
}

const SOURCE_GLYPHS = {
  linear: LinearIcon,
  github: GitHubIcon,
  webhook: HookIcon,
} as const;

function sourceGlyph(source: BotTriggerSource): JSX.Element {
  const Glyph = SOURCE_GLYPHS[source];
  return <Glyph size="sm" className="fg-secondary" aria-hidden="true" />;
}

export function BotTriggersPanel(props: BotTriggersPanelProps): JSX.Element {
  const { botId, triggers, loadFailed, failure, onRetry, testIdPrefix } = props;
  const prefix = `${testIdPrefix}-triggers`;
  const [tab, setTab] = useState<BotTriggerSource>(() =>
    readLastTriggersTab(botId),
  );
  const [shownBot, setShownBot] = useState(botId);
  if (shownBot !== botId) {
    setShownBot(botId);
    setTab(readLastTriggersTab(botId));
  }
  const [removing, setRemoving] = useState<BotTriggerSource | null>(null);
  const setUp = triggers !== null && triggers[tab] !== null;

  let body: ReactNode;
  if (loadFailed) {
    body = (
      <ErrorState
        space="panel"
        message={COPY.loadFailed}
        onRetry={onRetry}
        testId={`${prefix}-load-error`}
        retryTestId={`${prefix}-retry`}
      />
    );
  } else if (triggers === null) {
    body = (
      <DelayedLoadingPlaceholder>
        <Skeleton loading label={COPY.loading} testId={`${prefix}-skeleton`}>
          <div className="min-h-64" />
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  } else if (triggers[tab] === null) {
    body = <SetUpSource {...props} source={tab} prefix={prefix} />;
  } else {
    body = (
      <SourceSection
        {...props}
        triggers={triggers}
        source={tab}
        prefix={prefix}
      />
    );
  }

  return (
    <div data-testid={`${prefix}-panel`}>
      <Stack gap="section">
        <div className="flex items-center justify-between gap-4">
          <SegmentedControl
            label={COPY.tabsLabel}
            semantics="tabs"
            width="content"
            value={tab}
            onChange={(next): void => {
              setTab(next);
              rememberTriggersTab(botId, next);
            }}
            options={BOT_TRIGGER_SOURCES.map((source) => ({
              value: source,
              label: COPY.sources[source],
              leading: sourceGlyph(source),
              dataTestId: `${prefix}-tab-${source}`,
            }))}
          />
          {setUp ? (
            <SourceMoreMenu
              key={tab}
              name={COPY.sources[tab]}
              id={`${prefix}-${tab}`}
              onRemove={(): void => setRemoving(tab)}
              labels={
                tab === 'linear' && triggers?.linear
                  ? linearLabelChoice(props, triggers.linear.label)
                  : undefined
              }
            />
          ) : null}
        </div>
        {failure === null ? null : (
          <Notice
            intent="attention"
            announcement="assertive"
            data-testid={`${prefix}-failure`}
          >
            {failure === 'settings_unreadable'
              ? COPY.unreadable
              : COPY.saveFailed}
          </Notice>
        )}
        {body}
      </Stack>
      {removing === null ? null : (
        <ConfirmDialog
          title={COPY.removeTitle[removing]}
          message={COPY.removeBody}
          confirmLabel={COPY.remove}
          destructive
          focusCancel
          onConfirm={(): void => {
            setRemoving(null);
            props.onChange({ op: 'remove', source: removing });
          }}
          onCancel={(): void => setRemoving(null)}
          dataTestId={`${prefix}-remove-dialog`}
          confirmTestId={`${prefix}-remove-confirm`}
          cancelTestId={`${prefix}-remove-cancel`}
        />
      )}
    </div>
  );
}

/**
 * Change label's choices: the Bot's default first, then its current label
 * and the host's, each once.
 */
function linearLabelChoice(
  { botName, linearLabels = [], onChange }: BotTriggersPanelProps,
  stored: string | null,
): LabelChoice {
  const defaultLabel = defaultBotTriggerLabel(botName);
  const current = stored ?? defaultLabel;
  return {
    options: [...new Set([defaultLabel, current, ...linearLabels])],
    current,
    onPick: (label): void => onChange({ op: 'setLinearLabel', label }),
  };
}

interface LabelChoice {
  readonly options: readonly string[];
  readonly current: string;
  readonly onPick: (label: string) => void;
}

/** A tab whose source isn't set up: one line and one button. */
function SetUpSource({
  source,
  botName,
  hasPinnedProjects,
  onChange,
  prefix,
}: BotTriggersPanelProps & {
  readonly source: BotTriggerSource;
  readonly prefix: string;
}): JSX.Element {
  const noPins = source === 'github' && !hasPinnedProjects;
  const line = noPins ? COPY.setUpLine.githubNoPins : COPY.setUpLine[source];
  return (
    <div className="flex min-h-64 items-center justify-center">
      <EmptyState
        testId={`${prefix}-${source}-empty`}
        art={SOURCE_GLYPHS[source]}
        title={COPY.notSetUp[source]}
        subtitle={line}
        inset="none"
        action={
          <Button
            variant="secondary"
            size="compact"
            disabled={noPins}
            onClick={(): void =>
              onChange(
                source === 'linear'
                  ? {
                      op: 'setUp',
                      source,
                      label: defaultBotTriggerLabel(botName),
                    }
                  : { op: 'setUp', source },
              )
            }
            data-testid={`${prefix}-${source}-setup`}
          >
            {COPY.setUpAction[source]}
          </Button>
        }
      />
    </div>
  );
}

/**
 * Text the person types or applies elsewhere (a mention, a label, a user, a
 * repository). Clicking copies exactly that text.
 */
function CopyText({
  text,
  testId,
}: {
  readonly text: string;
  readonly testId: string;
}): JSX.Element {
  const { copied, announcement, copy } = useAnnouncedCopy({
    failureAnnouncement: COPY.copyFailed,
  });
  return (
    <span className="inline-flex align-baseline">
      <Tooltip label={copied ? COPY.copied : COPY.clickToCopy}>
        <Chip
          onClick={(): void => {
            void copy(text, document);
          }}
          actionTestId={testId}
        >
          <span className={REPLAY_MASK_CLASS}>{text}</span>
        </Chip>
      </Tooltip>
      <CopyStatusRegion announcement={announcement} />
    </span>
  );
}

function RepositoryNames({
  repositories,
  id,
}: {
  readonly repositories: readonly string[];
  readonly id: string;
}): JSX.Element {
  return (
    <>
      {repositories.map((repository, index) => (
        <Fragment key={repository}>
          {index > 0 ? ', ' : null}
          <CopyText text={repository} testId={`${id}-chip-repo-${index}`} />
        </Fragment>
      ))}
    </>
  );
}

function eventLine(
  kind: BotTriggerEventKind,
  { botName, repositories, linearAppUser }: BotTriggersPanelProps,
  label: string,
  id: string,
): ReactNode {
  const repos =
    repositories.length === 0 ? (
      COPY.pinnedProjects
    ) : (
      <RepositoryNames repositories={repositories} id={id} />
    );
  switch (kind) {
    case 'assigned':
      return (
        <>
          Assign an issue to{' '}
          <CopyText text={linearAppUser} testId={`${id}-chip-assignee`} /> with
          the <CopyText text={label} testId={`${id}-chip-assign-label`} />{' '}
          label, and <span className={REPLAY_MASK_CLASS}>{botName}</span> picks
          it up.
        </>
      );
    case 'mentioned':
      return (
        <>
          Write{' '}
          <CopyText
            text={`@${botTriggerSlug(botName)}`}
            testId={`${id}-chip-mention`}
          />{' '}
          in a comment to ask it something.
        </>
      );
    case 'labelled':
      return (
        <>
          Add the <CopyText text={label} testId={`${id}-chip-label`} /> label to
          any issue to hand it over.
        </>
      );
    case 'ci_failed':
      return (
        <>A check fails on your PR in {repos} and the Bot looks into it.</>
      );
    case 'pr_merged':
      return <>Your PR in {repos} merges and the Bot follows up.</>;
    case 'review_requested':
      return (
        <>You’re asked to review a PR in {repos} and the Bot prepares notes.</>
      );
    case 'call':
      return (
        <>
          POST to its webhook URL to start{' '}
          <span className={REPLAY_MASK_CLASS}>{botName}</span>. The request body
          becomes the event.
        </>
      );
  }
}

/** One set-up source: a toggle row per event. */
function SourceSection(
  props: BotTriggersPanelProps & {
    readonly source: BotTriggerSource;
    readonly triggers: BotTriggerSettings;
    readonly prefix: string;
  },
): JSX.Element {
  const { source, triggers, botName, onChange, prefix } = props;
  const id = `${prefix}-${source}`;
  const label = triggers.linear?.label ?? defaultBotTriggerLabel(botName);
  const events: Readonly<Record<string, boolean>> =
    triggers[source]?.events ?? {};
  const kinds: readonly BotTriggerEventKind[] = BOT_TRIGGER_EVENT_KINDS[source];
  return (
    <SettingsRowsSection dataTestId={`${id}-section`}>
      {kinds.map((kind) => (
        <EventToggleRow
          key={kind}
          name={COPY.events[kind]}
          line={eventLine(kind, props, label, id)}
          checked={events[kind] === true}
          onChange={(on): void => {
            const change = botTriggerEventChange(source, kind, on);
            if (change !== null) onChange(change);
          }}
          testId={`${id}-event-${kind}`}
        >
          {source === 'webhook' ? (
            <p
              className="pt-1 text-xs fg-tertiary"
              data-testid={`${id}-available-soon`}
            >
              {COPY.webhookAvailableSoon}
            </p>
          ) : null}
        </EventToggleRow>
      ))}
    </SettingsRowsSection>
  );
}

/** A toggle row for one event, as "Always allow Bot changes" draws it. */
function EventToggleRow({
  name,
  line,
  checked,
  onChange,
  testId,
  children,
}: {
  readonly name: string;
  readonly line: ReactNode;
  readonly checked: boolean;
  readonly onChange: (on: boolean) => void;
  readonly testId: string;
  readonly children?: ReactNode;
}): JSX.Element {
  const lineId = useId();
  return (
    <SettingsRowsRow
      label={name}
      description={<span id={lineId}>{line}</span>}
      control={
        <ToggleSwitch
          label={name}
          describedBy={lineId}
          checked={checked}
          onChange={onChange}
          dataTestId={testId}
        />
      }
      dataTestId={`${testId}-row`}
    >
      {children}
    </SettingsRowsRow>
  );
}

/**
 * The source's ⋯ on the tab row: Remove, and for Linear Change label, which
 * opens a label picker at the same place.
 */
function SourceMoreMenu({
  name,
  id,
  onRemove,
  labels,
}: {
  readonly name: string;
  readonly id: string;
  readonly onRemove: () => void;
  readonly labels?: LabelChoice;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <Tooltip label={COPY.moreActions}>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={`${COPY.moreActions}: ${name}`}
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
        aria-label={`${COPY.moreActions}: ${name}`}
        data-testid={`${id}-menu`}
        className="min-w-52 max-w-72"
      >
        <ActionMenuRowStyle>
          {labels === undefined ? null : (
            <>
              <MenuItem
                onClick={(): void => {
                  setOpen(false);
                  setPicking(true);
                }}
                data-testid={`${id}-change-label`}
              >
                <MenuItemIcon>
                  <LabelIcon size="sm" aria-hidden="true" />
                </MenuItemIcon>
                {COPY.changeLabel}
              </MenuItem>
              <MenuDivider />
            </>
          )}
          <MenuItem
            tone="destructive"
            onClick={(): void => {
              setOpen(false);
              onRemove();
            }}
            data-testid={`${id}-remove`}
          >
            <MenuItemIcon>
              <TrashIcon size="sm" aria-hidden="true" />
            </MenuItemIcon>
            {COPY.remove}
          </MenuItem>
        </ActionMenuRowStyle>
      </Menu>
      {labels === undefined ? null : (
        <Menu
          open={picking}
          onOpenChange={setPicking}
          anchorRef={anchorRef}
          returnFocusRef={triggerRef}
          placement="bottom-right"
          gap={MENU_GAP}
          interaction="menu"
          aria-label={COPY.labelPicker}
          data-testid={`${id}-label-picker`}
          className="min-w-52 max-w-72"
        >
          <ActionMenuRowStyle>
            {labels.options.map((option, index) => (
              <MenuItem
                key={option}
                role="menuitemradio"
                aria-checked={option === labels.current}
                onClick={(): void => {
                  setPicking(false);
                  if (option !== labels.current) labels.onPick(option);
                }}
                data-testid={`${id}-label-option-${index}`}
              >
                <MenuItemIcon>
                  {option === labels.current ? (
                    <CheckIcon size="sm" aria-hidden />
                  ) : null}
                </MenuItemIcon>
                <span className={`truncate ${REPLAY_MASK_CLASS}`}>
                  {option}
                </span>
              </MenuItem>
            ))}
          </ActionMenuRowStyle>
        </Menu>
      )}
    </>
  );
}
