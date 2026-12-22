'use client';

/**
 * A custom Bot's trigger sources (CAN-10216): what starts the Bot from
 * Linear, GitHub or a webhook, after the Bot's Slack settings when the host
 * shows them (CAN-10305). Presentational: the host reads and saves the
 * Bot's triggers and passes each change on. The web shows every source in
 * tabs, read only; desktop's Triggers table opens one source at a time in a
 * dialog (`only`): New trigger (`BotTriggerAddPanel`) or a row's Edit
 * (`BotTriggerEditPanel`), CAN-10654.
 *
 * Patterns it reuses:
 * - One tab per source, navigation only: `SegmentedControl` with
 *   `semantics="tabs"`, as Settings → Memory's mode switch.
 * - A source not set up is a `BotSourceIntro`: a heading that says what
 *   happens, one line, one primary button.
 * - Each event is a settings toggle row with one muted line, as Bot
 *   settings' "Always allow Bot changes" (`SettingsRowsRow` + `ToggleSwitch`).
 * - Text to type or apply elsewhere is a shared `Chip`: click to copy.
 * - The webhook's URL (CAN-10218) sits in its row as Settings → External
 *   agents shows a command: a sunken `Surface` with a bare `CodeBlock`, a
 *   `CopyButton` and Regenerate behind a confirm. The host creates, reads and
 *   removes it (`webhook`); a host without it says the URL is available soon.
 * - Source actions sit in one ghost ⋯ menu, as `DetailMoreMenu` draws it.
 * - Read-only (`readOnly`, web Remote Control, CAN-10466): a neutral notice
 *   says where to change them, as read-only Bot settings do; toggles are
 *   disabled and nothing offers an action. The webhook shows only whether
 *   its URL is set.
 * - A Bot made from a template (CAN-10493): a source not set up names what
 *   the template suggests on its own line above the usual one; Turn on sets
 *   it up with exactly those events once the source's prerequisite holds.
 *   A read-only host passes no template, so the web shows no suggestion.
 * - Telegram (CAN-10499), after Slack: one line saying where the person's
 *   Telegram link sends messages, with at most one button (Open
 *   Connections, or Turn on for this computer), then the Answer Telegram
 *   messages toggle. Links are managed only in Settings → Connections.
 * - Gmail (CAN-10507), last, where the host passes `gmail`: Turn on, then
 *   the computer's Gmail status, the New email toggle and the filter
 *   (`GmailTriggerSection`). A computer that doesn't say whether Gmail is
 *   set up (web, older or newer than this browser) shows that, never "not
 *   set up".
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  BOT_TRIGGER_EVENT_KINDS,
  botTriggerEventChange,
  botTriggerSlug,
  defaultBotTriggerLabel,
  type BotTriggerChange,
  type BotGmailTriggerShown,
  type BotTriggerEventKind,
  type BotTriggersShown,
} from '@canopy/protocol/bots/bot-triggers';
import {
  botTemplateTriggerSuggestion,
  type BotTemplateProvenance,
} from '@canopy/protocol/bots/bot-templates';
import {
  ActionMenuRowStyle,
  Button,
  ChoiceField,
  Chip,
  CodeBlock,
  ConfirmDialog,
  CopyButton,
  CopyStatusRegion,
  DelayedLoadingPlaceholder,
  ErrorState,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  Notice,
  NoticeButton,
  SegmentedControl,
  SettingsRowsSection,
  Skeleton,
  Stack,
  Surface,
  Tooltip,
  useAnnouncedCopy,
} from '@canopy/ui-shared/components';
import {
  CheckIcon,
  GitHubIcon,
  HookIcon,
  LabelIcon,
  LinearIcon,
  MailIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  SlackIcon,
  TelegramIcon,
  TrashIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_TRIGGERS_COPY as COPY } from '../bots-copy';
import {
  useEnsureDefaultLinearLabel,
  type LinearConnectionState,
  type LinearTriggerConnection,
} from './linear-connection';
import { SLACK_INTEREST_COPY } from '../../orchestrator/SlackInterestTermsPanel';
import {
  MESSAGING_PAUSED_TEXT,
  messagingChannelUnavailableText,
  messagingListenSaveFailedText,
} from '../../settings/messaging/messaging-apps-copy';
import {
  TELEGRAM_UNNAMED_ACCOUNT_PHRASE,
  telegramAttentionText,
} from '../../settings/telegram/telegram-link-copy';
import type { BotTelegramTrigger } from './telegram-link';
import { EventToggleRow } from './EventToggleRow';
import type { BotGmailTrigger } from './gmail-trigger';
import { GmailTriggerSection } from './GmailTriggerSection';
import {
  thisComputerSetupFailedText,
  useThisComputerSetup,
  type BotThisComputerSetupHost,
  type ThisComputerSetup,
  type ThisComputerSetupSource,
} from './this-computer-setup';
import {
  readLastTriggersTab,
  rememberTriggersTab,
  TRIGGERS_SUB_TABS,
  type TriggersSubTab,
  type TriggersTabSource,
} from './triggers-tab-memory';

const MENU_GAP = 4;

/** How a tab pins a project to the Bot before it turns on (CAN-10616 P7). */
export interface BotTriggersPinProject {
  /** The host's project picker; `picked` is `''` until one is chosen. */
  readonly renderPicker: (
    picked: string,
    onPick: (projectId: string) => void,
  ) => ReactNode;
  /** Pins `projectId` to the Bot. Resolves whether it was pinned. */
  readonly pin: (projectId: string) => Promise<boolean>;
}

export interface BotTriggersPanelProps {
  readonly botId: string;
  readonly botName: string;
  /** The stored triggers; `null` while they are read or after a failed read. */
  readonly triggers: BotTriggersShown | null;
  readonly loadFailed: boolean;
  /** Why the last change wasn't saved; the host reads the stored value again. */
  readonly failure: BotsWriteFailureReason | null;
  readonly onRetry: () => void;
  readonly onChange: (change: BotTriggerChange) => void;
  /** Whether the Bot has pinned projects: where GitHub events come from. */
  readonly hasPinnedProjects: boolean;
  /**
   * CAN-10616 P7: a tab that needs a pinned project, for a Bot with none,
   * offers the host's project picker inline; Turn on pins the picked
   * project, then turns the source on. Absent: the tab asks for a pin.
   */
  readonly pinProject?: BotTriggersPinProject;
  /**
   * The pinned projects' names, or none when the host can't name every one
   * (the lines then say "its pinned projects").
   */
  readonly repositories: readonly string[];
  /**
   * Labels Change label offers besides the Bot's default and its current
   * one (the Linear workspace's, once Linear is connected).
   */
  readonly linearLabels?: readonly string[];
  /**
   * The Linear connection for this computer (CAN-10221). Without it the
   * Linear tab sets up at once, as before Linear was live.
   */
  readonly linear?: LinearTriggerConnection;
  /**
   * The Bot's webhook URL (CAN-10218): Create URL, Regenerate and Remove go
   * through it. Without it the webhook row says its URL is available soon.
   */
  readonly webhook?: BotWebhookHost;
  /**
   * Sets this computer up for agents in place (CAN-10271). Without it, a
   * computer that isn't set up only says so.
   */
  readonly thisComputer?: BotThisComputerSetupHost;
  /**
   * The Bot's Slack settings, the first tab (CAN-10305); absent or `null`
   * while Slack isn't shown for this Bot, so there is no Slack tab.
   */
  readonly slack?: ReactNode;
  /**
   * The Telegram tab (CAN-10499); absent where the host doesn't show it, so
   * there is no Telegram tab.
   */
  readonly telegram?: BotTelegramTrigger;
  /**
   * The Gmail tab (CAN-10507): the computer's Gmail status and what the host
   * can do about it. Absent where the host doesn't show Gmail.
   */
  readonly gmail?: BotGmailTrigger;
  /**
   * Shown but not changed here (CAN-10466): nothing calls `onChange`, and the
   * host passes no `linear`, `webhook` or `thisComputer`.
   */
  readonly readOnly?: BotTriggersReadOnly;
  /**
   * The template the Bot was created from, as it recorded it (CAN-10493):
   * a source not set up shows what it suggests. Absent or `null` shows none.
   */
  readonly createdFromTemplate?: BotTemplateProvenance | null;
  readonly testIdPrefix: string;
  /**
   * Just this source, without the source tabs: the Triggers tab's dialog
   * for one kind of trigger (New trigger, or a row's Edit).
   */
  readonly only?: TriggersSubTab;
  /**
   * With `only` on a saved source: what the dialog shows in place of the
   * source's switches (the events to add, or one trigger's options), under
   * the source's own status (connection, this computer).
   */
  readonly setUpContent?: ReactNode;
}

/** What a read-only host knows beyond the triggers themselves. */
export interface BotTriggersReadOnly {
  /** Whether the Bot's webhook has a URL; the URL itself isn't shown. */
  readonly webhookUrlSet: boolean;
}

/** What a host gives the Webhook tab for the Bot's URL. */
export interface BotWebhookHost {
  /** The Bot's URL; `null` when none works, `undefined` while it is read. */
  readonly url: string | null | undefined;
  /** Why the last Create, Regenerate or Remove failed, as shown. */
  readonly failure: string | null;
  /** Create URL and Regenerate: a new URL; the old one stops working. */
  readonly rotate: () => void;
  /** Remove: the URL stops working, then the webhook is removed. */
  readonly remove: () => void;
  /**
   * Create URL can't work until this computer is set up for agents: it has
   * no relay identity, or the last Create was refused for it.
   */
  readonly needsComputerSetup: boolean;
}

export const SOURCE_GLYPHS = {
  slack: SlackIcon,
  telegram: TelegramIcon,
  linear: LinearIcon,
  github: GitHubIcon,
  webhook: HookIcon,
  gmail: MailIcon,
} as const;

function sourceGlyph(source: TriggersSubTab): JSX.Element {
  const Glyph = SOURCE_GLYPHS[source];
  return <Glyph size="sm" className="fg-secondary" aria-hidden="true" />;
}

export function BotTriggersPanel(props: BotTriggersPanelProps): JSX.Element {
  const { botId, triggers, loadFailed, failure, onRetry, testIdPrefix } = props;
  const prefix = `${testIdPrefix}-triggers`;
  const slack = props.slack ?? null;
  const [remembered, setRemembered] = useState<TriggersSubTab>(() =>
    readLastTriggersTab(botId),
  );
  const [shownBot, setShownBot] = useState(botId);
  if (shownBot !== botId) {
    setShownBot(botId);
    setRemembered(readLastTriggersTab(botId));
  }
  const chosen = props.only ?? remembered;
  const setTab = (next: TriggersSubTab): void => {
    setRemembered(next);
    rememberTriggersTab(botId, next);
  };
  // Telegram shows once its read says it is offered here, or while that
  // read runs when it was the tab left open, so it neither flashes nor
  // jumps.
  const telegram = props.telegram;
  const telegramShown =
    telegram !== undefined &&
    telegram.link.kind !== 'unavailable' &&
    (telegram.link.kind !== 'loading' || chosen === 'telegram');
  const tabs = TRIGGERS_SUB_TABS.filter(
    (option) =>
      (option !== 'slack' || slack !== null) &&
      (option !== 'telegram' || telegramShown) &&
      (option !== 'gmail' || props.gmail !== undefined),
  );
  // A tab chosen but not shown (Slack, Telegram or Gmail off here): Linear,
  // without forgetting the choice. A dialog's one source is always shown.
  const tab: TriggersSubTab =
    props.only ?? (tabs.includes(chosen) ? chosen : 'linear');
  const [removing, setRemoving] = useState<TriggersTabSource | null>(null);
  // Once this computer is set up, Linear reads its computers again (both
  // tabs use that read), and the webhook does what was asked: Create URL, or
  // the Regenerate that was refused.
  const { linear, webhook } = props;
  const telegramWatchSetUp = props.telegram?.watchSetUp;
  const onSetUp = useCallback(
    (source: ThisComputerSetupSource): void => {
      linear?.retry();
      if (source === 'webhook') webhook?.rotate();
      // Telegram reads its link until it no longer says Set up (T7).
      if (source === 'telegram') telegramWatchSetUp?.();
    },
    [linear, telegramWatchSetUp, webhook],
  );
  const computerSetup = useThisComputerSetup(props.thisComputer, onSetUp);
  const readOnly = props.readOnly !== undefined;
  const setUp =
    !readOnly &&
    tab !== 'slack' &&
    tab !== 'telegram' &&
    triggers !== null &&
    triggers[tab] !== null &&
    triggers[tab] !== undefined;
  useEnsureDefaultLinearLabel(
    props.linear,
    triggers?.linear ?? null,
    props.botName,
  );

  let body: ReactNode;
  if (tab === 'slack') {
    body = slack;
  } else if (tab === 'telegram') {
    body =
      telegram === undefined ? null : (
        <TelegramSection
          telegram={telegram}
          botName={props.botName}
          readOnly={readOnly}
          loadFailed={loadFailed}
          onRetry={onRetry}
          computerSetup={
            props.thisComputer === undefined ? null : computerSetup
          }
          appName={props.thisComputer?.appName ?? ''}
          id={`${prefix}-telegram`}
        />
      );
  } else if (loadFailed) {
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
  } else if (props.setUpContent !== undefined) {
    body = (
      <SourceStatus
        {...props}
        source={tab}
        prefix={prefix}
        computerSetup={computerSetup}
      >
        {props.setUpContent}
      </SourceStatus>
    );
  } else if (tab === 'gmail') {
    body = <GmailTab {...props} settings={triggers.gmail} prefix={prefix} />;
  } else if (triggers[tab] === null) {
    body =
      !readOnly &&
      tab !== 'github' &&
      props.thisComputer !== undefined &&
      needsComputerSetup(props, tab, computerSetup.succeeded) ? (
        <ComputerSetupState
          source={tab}
          suggestion={suggestionLine(props, tab, prefix)}
          setup={computerSetup}
          appName={props.thisComputer.appName}
          sourceFailure={
            tab === 'webhook' ? (props.webhook?.failure ?? null) : null
          }
          prefix={prefix}
        />
      ) : (
        <SetUpSource {...props} source={tab} prefix={prefix} />
      );
  } else {
    body = (
      <SourceSection
        {...props}
        triggers={triggers}
        source={tab}
        prefix={prefix}
        computerSetup={computerSetup}
      />
    );
  }

  return (
    <div data-testid={`${prefix}-panel`}>
      <Stack gap="section">
        {props.only !== undefined ? null : (
          <div className="flex items-center justify-between gap-4">
            <SegmentedControl
              label={COPY.tabsLabel}
              semantics="tabs"
              width="content"
              value={tab}
              onChange={setTab}
              options={tabs.map((option) => ({
                value: option,
                label:
                  option === 'slack'
                    ? SLACK_INTEREST_COPY.tab
                    : option === 'telegram'
                      ? COPY.telegram.tab
                      : COPY.sources[option],
                leading: sourceGlyph(option),
                dataTestId: `${prefix}-tab-${option}`,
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
        )}
        {!readOnly || tab === 'slack' ? null : (
          <Notice
            intent="neutral"
            title={COPY.readOnly.title}
            data-testid={`${prefix}-read-only`}
          >
            {COPY.readOnly.body}
          </Notice>
        )}
        {tab === 'slack' ? null : (
          <BotTriggersFailure failure={failure} testId={`${prefix}-failure`} />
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
            if (removing === 'webhook' && props.webhook !== undefined)
              props.webhook.remove();
            else props.onChange({ op: 'remove', source: removing });
          }}
          onCancel={(): void => setRemoving(null)}
          dataTestId={`${prefix}-remove-dialog`}
          confirmTestId={`${prefix}-remove-confirm`}
          cancelTestId={`${prefix}-remove-cancel`}
        />
      )}
      {computerSetup.phase.kind !== 'confirming' ||
      props.thisComputer === undefined ? null : (
        <ConfirmDialog
          title={COPY.thisComputer.confirmTitle}
          message={COPY.thisComputer.confirmBody(
            props.thisComputer.appName,
            props.thisComputer.allowsUpdates,
          )}
          confirmLabel={COPY.thisComputer.confirm}
          focusCancel
          onConfirm={computerSetup.confirm}
          onCancel={computerSetup.cancel}
          dataTestId={`${prefix}-computer-setup-dialog`}
          confirmTestId={`${prefix}-computer-setup-confirm`}
          cancelTestId={`${prefix}-computer-setup-cancel`}
        />
      )}
    </div>
  );
}

/**
 * A source's intro, left-aligned with the panel: a small muted icon, a
 * heading that says what happens, one muted line, then its one action.
 */
export function BotSourceIntro({
  icon: Icon,
  testId,
  title,
  line,
  action,
}: {
  readonly icon: AppIcon;
  readonly testId: string;
  readonly title: ReactNode;
  readonly line: ReactNode;
  readonly action?: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-col items-start gap-3" data-testid={testId}>
      <div className="flex min-w-0 items-start gap-2.5">
        <Icon size="sm" className="mt-0.5 shrink-0 fg-tertiary" aria-hidden />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-s font-medium fg-primary">{title}</span>
          <span className="text-s fg-secondary">{line}</span>
        </div>
      </div>
      {action === undefined ? null : <div className="pl-6">{action}</div>}
    </div>
  );
}

/**
 * Whether a tab stops at "this computer isn't set up for agents" (CAN-10271):
 * Linear can't name this computer among the person's paired ones; the
 * webhook can't create its URL for the same reason, or because its host says
 * so. Only where the host can set this computer up.
 */
function needsComputerSetup(
  { thisComputer, linear, webhook }: BotTriggersPanelProps,
  source: TriggersTabSource,
  /** Set up here since: Linear's earlier read no longer counts. */
  succeeded: boolean,
): boolean {
  if (thisComputer === undefined) return false;
  const notPaired = linear?.state.kind === 'not_paired';
  if (source === 'linear') return notPaired;
  if (source === 'webhook')
    return (
      webhook !== undefined &&
      ((notPaired && !succeeded) || webhook.needsComputerSetup)
    );
  return false;
}

/** A set-up source waiting for this computer: the notice above its toggles. */
function ComputerSetupNotice({
  source,
  setup,
  appName,
  id,
}: {
  readonly source: ThisComputerSetupSource;
  readonly setup: ThisComputerSetup;
  readonly appName: string;
  readonly id: string;
}): JSX.Element {
  const { phase } = setup;
  const failed = phase.kind === 'failed' && phase.source === source;
  return (
    <Notice
      intent="attention"
      data-testid={`${id}-computer-setup`}
      actions={
        <NoticeButton
          busy={phase.kind === 'running'}
          busyLabel={COPY.thisComputer.busy}
          onClick={(): void => setup.start(source)}
          data-testid={`${id}-computer-setup-start`}
        >
          {failed ? COPY.thisComputer.retry : COPY.thisComputer.action}
        </NoticeButton>
      }
      detail={
        failed ? thisComputerSetupFailedText(phase.reason, appName) : undefined
      }
      announceDetail
    >
      {COPY.thisComputer.line}
    </Notice>
  );
}

/** A tab that waits for this computer: one line and one button. */
function ComputerSetupState({
  source,
  suggestion,
  setup,
  appName,
  sourceFailure,
  prefix,
}: {
  readonly source: ThisComputerSetupSource;
  /** What the Bot's template suggests here, if anything. */
  readonly suggestion: ReactNode;
  readonly setup: ThisComputerSetup;
  readonly appName: string;
  /** Why the source's own step (the webhook's Create) last failed. */
  readonly sourceFailure: string | null;
  readonly prefix: string;
}): JSX.Element {
  const { phase } = setup;
  const failed = phase.kind === 'failed' && phase.source === source;
  const failure = failed
    ? thisComputerSetupFailedText(phase.reason, appName)
    : sourceFailure;
  return (
    <div className="flex flex-col gap-4">
      <BotSourceIntro
        icon={SOURCE_GLYPHS[source]}
        testId={`${prefix}-${source}-computer-setup`}
        title={COPY.notSetUp[source]}
        line={withSuggestion(suggestion, COPY.thisComputer.line)}
        action={
          <Button
            variant="primary"
            size="compact"
            loading={phase.kind === 'running'}
            loadingLabel={COPY.thisComputer.busy}
            disabled={phase.kind === 'running'}
            onClick={(): void => setup.start(source)}
            data-testid={`${prefix}-${source}-computer-setup-start`}
          >
            {failed ? COPY.thisComputer.retry : COPY.thisComputer.action}
          </Button>
        }
      />
      {failure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid={`${prefix}-${source}-computer-setup-failure`}
        >
          {failure}
        </Notice>
      )}
    </div>
  );
}

/**
 * Change label's choices: the Bot's default first, then its current label
 * and the host's, each once.
 */
function linearLabelChoice(
  { botName, linearLabels = [], linear, onChange }: BotTriggersPanelProps,
  stored: string | null,
): LabelChoice {
  const defaultLabel = defaultBotTriggerLabel(botName);
  const current = stored ?? defaultLabel;
  return {
    options: [
      ...new Set([
        defaultLabel,
        current,
        ...(linear?.labels ?? []),
        ...linearLabels,
      ]),
    ],
    current,
    onPick: (label): void => onChange({ op: 'setLinearLabel', label }),
  };
}

interface LabelChoice {
  readonly options: readonly string[];
  readonly current: string;
  readonly onPick: (label: string) => void;
}

/**
 * The line naming what the Bot's template suggests for `source` ("Suggested
 * by PR reviewer: Review requested"), or `null`. Never on a read-only host.
 */
function suggestionLine(
  props: BotTriggersPanelProps,
  source: TriggersTabSource,
  prefix: string,
): ReactNode {
  if (props.readOnly !== undefined) return null;
  const suggestion = botTemplateTriggerSuggestion(
    props.createdFromTemplate ?? null,
    source,
  );
  return suggestion === null ? null : (
    <span className="block" data-testid={`${prefix}-${source}-suggestion`}>
      {COPY.suggestedBy(
        suggestion.templateName,
        suggestion.events.map((kind) => COPY.events[kind]),
      )}
    </span>
  );
}

/** A not-set-up state's subtitle: the template's suggestion, then `line`. */
function withSuggestion(suggestion: ReactNode, line: ReactNode): ReactNode {
  return suggestion === null ? (
    line
  ) : (
    <>
      {suggestion}
      <span className="block">{line}</span>
    </>
  );
}

/**
 * Turn on for a source the Bot's template suggests: exactly its events
 * (Linear with the Bot's default label). `null` when it suggests nothing
 * here, and for the webhook, whose Create URL turns on its one event.
 */
function suggestedSetUp(
  { createdFromTemplate, botName }: BotTriggersPanelProps,
  source: TriggersTabSource,
): BotTriggerChange | null {
  const provenance = createdFromTemplate ?? null;
  if (source === 'linear') {
    const suggestion = botTemplateTriggerSuggestion(provenance, source);
    return suggestion === null
      ? null
      : {
          op: 'setUpWith',
          source,
          events: [...suggestion.events],
          label: defaultBotTriggerLabel(botName),
        };
  }
  if (source === 'github') {
    const suggestion = botTemplateTriggerSuggestion(provenance, source);
    return suggestion === null
      ? null
      : { op: 'setUpWith', source, events: [...suggestion.events] };
  }
  return null;
}

/**
 * What Turn on saves for a source not set up: the template's suggestion,
 * else the source with its default events (Linear with the Bot's label).
 */
function setUpChange(
  props: BotTriggersPanelProps,
  source: TriggersTabSource,
): BotTriggerChange {
  return (
    suggestedSetUp(props, source) ??
    (source === 'linear'
      ? { op: 'setUp', source, label: defaultBotTriggerLabel(props.botName) }
      : { op: 'setUp', source })
  );
}

/** A tab whose source isn't set up: one line and one button. */
function SetUpSource(
  props: BotTriggersPanelProps & {
    readonly source: TriggersTabSource;
    readonly prefix: string;
  },
): JSX.Element {
  const { source, hasPinnedProjects, onChange, webhook, prefix, ...rest } =
    props;
  if (rest.readOnly !== undefined)
    return (
      <BotSourceIntro
        icon={SOURCE_GLYPHS[source]}
        testId={`${prefix}-${source}-empty`}
        title={COPY.notSetUp[source]}
        line={COPY.readOnly.setUpLine}
      />
    );
  const linear = source === 'linear' ? rest.linear : undefined;
  if (linear !== undefined && linear.state.kind !== 'ready')
    return (
      <div className="flex flex-col gap-4">
        <BotSourceIntro
          icon={SOURCE_GLYPHS[source]}
          testId={`${prefix}-${source}-empty`}
          title={COPY.notSetUp[source]}
          line={withSuggestion(
            suggestionLine(props, source, prefix),
            linearStateLine(linear.state, false),
          )}
          action={
            <LinearConnectAction
              linear={linear}
              id={`${prefix}-${source}`}
              inNotice={false}
            />
          }
        />
        {linear.refusal === null ? null : (
          <Notice
            intent="attention"
            announcement="assertive"
            data-testid={`${prefix}-${source}-refusal`}
          >
            {COPY.linear.refusals[linear.refusal]}
          </Notice>
        )}
      </div>
    );
  const noPins = source === 'github' && !hasPinnedProjects;
  if (noPins && rest.pinProject !== undefined)
    return (
      <PickProjectThenSetUp
        {...props}
        pinProject={rest.pinProject}
        // New trigger's dialog pins only, then shows the events to pick.
        change={props.only === undefined ? setUpChange(props, source) : null}
      />
    );
  const setUpLine = noPins
    ? COPY.setUpLine.githubNoPins
    : COPY.setUpLine[source];
  // Linear is connected here: say to which workspace (CAN-10234).
  const line = withSuggestion(
    suggestionLine(props, source, prefix),
    linear?.state.kind === 'ready' ? (
      <>
        <LinearConnectedLine workspaceName={linear.state.workspaceName} />{' '}
        {setUpLine}
      </>
    ) : (
      setUpLine
    ),
  );
  // Create URL asks the host for the URL; the host saves the webhook with it.
  const createUrl = source === 'webhook' ? webhook : undefined;
  return (
    <div className="flex flex-col gap-2">
      <BotSourceIntro
        icon={SOURCE_GLYPHS[source]}
        testId={`${prefix}-${source}-empty`}
        title={COPY.notSetUp[source]}
        line={line}
        action={
          <Button
            variant="primary"
            size="compact"
            disabled={noPins}
            onClick={(): void => {
              if (createUrl !== undefined) createUrl.rotate();
              else onChange(setUpChange(props, source));
            }}
            data-testid={`${prefix}-${source}-setup`}
          >
            {source === 'linear' && rest.linear !== undefined
              ? COPY.linear.turnOn
              : COPY.setUpAction[source]}
          </Button>
        }
      />
      {createUrl?.failure ? (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid={`${prefix}-${source}-setup-failure`}
        >
          {createUrl.failure}
        </Notice>
      ) : null}
    </div>
  );
}

/**
 * CAN-10616 P7: a tab that needs a pinned project, for a Bot with none. The
 * heading, the template's suggestion on its own line, one line, then the
 * host's project picker and Turn on: it pins the picked project, and only
 * once that is saved turns the source on. One Turn on at a time.
 */
function PickProjectThenSetUp(
  props: BotTriggersPanelProps & {
    readonly source: TriggersTabSource;
    readonly prefix: string;
    readonly pinProject: BotTriggersPinProject;
    /** Saved once the pin is; `null` pins only (Continue). */
    readonly change: BotTriggerChange | null;
  },
): JSX.Element {
  const { source, prefix, pinProject, change, onChange } = props;
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(
    () => (): void => {
      alive.current = false;
    },
    [],
  );
  const suggestion = suggestionLine(props, source, prefix);
  const turnOn = (): void => {
    if (picked === '' || running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(false);
    void pinProject
      .pin(picked)
      .catch(() => false)
      .then((pinned) => {
        running.current = false;
        if (!alive.current) return;
        setBusy(false);
        if (!pinned) setFailed(true);
        else if (change !== null) onChange(change);
      });
  };
  return (
    <div className="flex flex-col gap-2">
      <BotSourceIntro
        icon={SOURCE_GLYPHS[source]}
        testId={`${prefix}-${source}-pick-project`}
        title={COPY.notSetUp[source]}
        line={
          <>
            {suggestion === null ? null : (
              <span className="block fg-tertiary">{suggestion}</span>
            )}
            <span className="block">{COPY.setUpLine.githubPickProject}</span>
          </>
        }
        action={
          <div className="flex items-center gap-2">
            {pinProject.renderPicker(picked, (projectId): void => {
              setPicked(projectId);
              setFailed(false);
            })}
            <Button
              variant="primary"
              size="compact"
              loading={busy}
              disabled={picked === '' || busy}
              onClick={turnOn}
              data-testid={`${prefix}-${source}-setup`}
            >
              {change === null ? COPY.continue : COPY.setUpAction[source]}
            </Button>
          </div>
        }
      />
      {failed ? (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid={`${prefix}-${source}-pin-failure`}
        >
          {COPY.pinFailed}
        </Notice>
      ) : null}
    </div>
  );
}

/**
 * The Gmail tab: unknown when the computer doesn't say, Turn on when Gmail
 * isn't set up, or its section.
 */
function GmailTab(
  props: BotTriggersPanelProps & {
    readonly settings: BotTriggersShown['gmail'];
    readonly prefix: string;
  },
): JSX.Element | null {
  const { settings, gmail, prefix } = props;
  if (gmail === undefined) return null;
  if (settings === undefined)
    return (
      <BotSourceIntro
        icon={MailIcon}
        testId={`${prefix}-gmail-unknown`}
        title={COPY.sources.gmail}
        line={COPY.readOnly.gmailUnknown}
      />
    );
  if (settings === null)
    return <SetUpSource {...props} source="gmail" prefix={prefix} />;
  return (
    <GmailTriggerSection
      settings={settings}
      gmail={gmail}
      readOnly={props.readOnly !== undefined}
      onChange={props.onChange}
      id={`${prefix}-gmail`}
    />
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

/** A source whose tab is a toggle row per event: all but Gmail. */
type EventsTabSource = Exclude<TriggersTabSource, 'gmail'>;

function eventLine(
  kind: BotTriggerEventKind<EventsTabSource>,
  { botName, repositories }: BotTriggersPanelProps,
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
          <CopyText text={COPY.linear.appName} testId={`${id}-chip-assignee`} />{' '}
          with the <CopyText text={label} testId={`${id}-chip-assign-label`} />{' '}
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
          {hasNoHandleOfItsOwn(botName) ? (
            <span data-testid={`${id}-shared-handle`}>
              {' '}
              {COPY.linear.sharedHandle}
            </span>
          ) : null}
        </>
      );
    case 'labelled':
      return (
        <>
          Add the <CopyText text={label} testId={`${id}-chip-label`} /> label to
          any issue to hand it over.
          {hasNoHandleOfItsOwn(botName) ? (
            <span data-testid={`${id}-shared-label`}>
              {' '}
              {COPY.linear.sharedHandle}
            </span>
          ) : null}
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
          POST to this URL to start{' '}
          <span className={REPLAY_MASK_CLASS}>{botName}</span>. The request body
          becomes the event.
        </>
      );
  }
}

/**
 * Why the last save of the Bot's triggers failed, as a notice; nothing
 * when it didn't. The one wording, for the tabs, the dialogs and the
 * Triggers table.
 */
export function BotTriggersFailure({
  failure,
  testId,
}: {
  readonly failure: BotsWriteFailureReason | null;
  readonly testId: string;
}): JSX.Element | null {
  if (failure === null) return null;
  return (
    <Notice intent="attention" announcement="assertive" data-testid={testId}>
      {failure === 'settings_unreadable' ? COPY.unreadable : COPY.saveFailed}
    </Notice>
  );
}

/** One set-up source: a toggle row per event, under its status. */
function SourceSection(
  props: BotTriggersPanelProps & {
    readonly source: EventsTabSource;
    readonly triggers: BotTriggersShown;
    readonly prefix: string;
    readonly computerSetup: ThisComputerSetup;
  },
): JSX.Element {
  const { source, triggers, botName, onChange, prefix } = props;
  const id = `${prefix}-${source}`;
  const label = triggers.linear?.label ?? defaultBotTriggerLabel(botName);
  const events: Readonly<Record<string, boolean>> =
    triggers[source]?.events ?? {};
  const kinds: readonly BotTriggerEventKind<EventsTabSource>[] =
    BOT_TRIGGER_EVENT_KINDS[source];
  const section = (
    <SettingsRowsSection dataTestId={`${id}-section`}>
      {kinds.map((kind) => (
        <EventToggleRow
          key={kind}
          name={COPY.events[kind]}
          line={eventLine(kind, props, label, id)}
          checked={events[kind] === true}
          disabled={props.readOnly !== undefined}
          onChange={(on): void => {
            const change = botTriggerEventChange(source, kind, on);
            if (change !== null) onChange(change);
          }}
          testId={`${id}-event-${kind}`}
        >
          {source !== 'webhook' ? null : props.readOnly !== undefined ? (
            <p
              className="pt-1 text-xs fg-tertiary"
              data-testid={`${id}-url-read-only`}
            >
              {props.readOnly.webhookUrlSet
                ? COPY.readOnly.webhookUrlSet
                : COPY.readOnly.webhookUrlNotSet}
            </p>
          ) : props.webhook === undefined ? (
            <p
              className="pt-1 text-xs fg-tertiary"
              data-testid={`${id}-available-soon`}
            >
              {COPY.webhookAvailableSoon}
            </p>
          ) : (
            <WebhookUrl webhook={props.webhook} id={id} />
          )}
        </EventToggleRow>
      ))}
    </SettingsRowsSection>
  );
  return <SourceStatus {...props}>{section}</SourceStatus>;
}

/**
 * A source's status above what it shows (its switches, or a dialog's
 * events or options): this computer not set up for it, Linear connected
 * (Disconnect), or Linear set up but not connected here (Connect). Gmail
 * and GitHub have none here (Gmail's sits in its own section).
 */
function SourceStatus(
  props: BotTriggersPanelProps & {
    readonly source: TriggersTabSource;
    readonly prefix: string;
    readonly computerSetup: ThisComputerSetup;
    readonly children: ReactNode;
  },
): JSX.Element {
  const { source, prefix, children: section } = props;
  const id = `${prefix}-${source}`;
  const linear = source === 'linear' ? props.linear : undefined;
  // Set up, but this computer isn't: Linear can't reach it, or the
  // webhook's Regenerate was refused for it.
  const waitsForComputer =
    source === 'linear'
      ? needsComputerSetup(props, 'linear', props.computerSetup.succeeded)
      : source === 'webhook' && props.webhook?.needsComputerSetup === true;
  if (
    props.thisComputer !== undefined &&
    (source === 'linear' || source === 'webhook') &&
    waitsForComputer
  )
    return (
      <Stack gap="section">
        <ComputerSetupNotice
          source={source}
          setup={props.computerSetup}
          appName={props.thisComputer.appName}
          id={id}
        />
        {section}
      </Stack>
    );
  if (linear !== undefined && linear.state.kind === 'ready')
    return (
      <Stack gap="section">
        <LinearConnected
          linear={linear}
          workspaceName={linear.state.workspaceName}
          id={id}
        />
        {section}
      </Stack>
    );
  if (linear === undefined || linear.state.kind === 'loading')
    return <>{section}</>;
  // Set up but not connected here: the toggles stay, with why they don't
  // start the Bot yet and the way to fix it.
  return (
    <Stack gap="section">
      <Notice
        intent="attention"
        data-testid={`${id}-connection`}
        actions={<LinearConnectAction linear={linear} id={id} inNotice />}
        detail={
          linear.refusal === null
            ? undefined
            : COPY.linear.refusals[linear.refusal]
        }
        announceDetail
      >
        {linearStateLine(linear.state, true)}
      </Notice>
      {section}
    </Stack>
  );
}

/** Where Linear is connected; the workspace's name is masked. */
function LinearConnectedLine({
  workspaceName,
}: {
  readonly workspaceName: string;
}): JSX.Element {
  return workspaceName === '' ? (
    <>{COPY.linear.connectedAnyWorkspace}</>
  ) : (
    <Masked parts={COPY.linear.connectedTo} name={workspaceName} />
  );
}

/**
 * Linear is connected here (CAN-10234): the workspace, and Disconnect after
 * a confirm. Disconnecting stops Linear for every Bot on this computer.
 */
function LinearConnected({
  linear,
  workspaceName,
  id,
}: {
  readonly linear: LinearTriggerConnection;
  readonly workspaceName: string;
  readonly id: string;
}): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <Notice
        data-testid={`${id}-connected`}
        actions={
          <NoticeButton
            busy={linear.disconnecting}
            busyLabel={COPY.linear.disconnecting}
            onClick={(): void => setConfirming(true)}
            data-testid={`${id}-disconnect`}
          >
            {COPY.linear.disconnect}
          </NoticeButton>
        }
        detail={
          linear.refusal === 'disconnect_failed'
            ? COPY.linear.refusals.disconnect_failed
            : undefined
        }
        announceDetail
      >
        <LinearConnectedLine workspaceName={workspaceName} />
      </Notice>
      {confirming ? (
        <ConfirmDialog
          title={COPY.linear.disconnectTitle}
          message={COPY.linear.disconnectBody}
          confirmLabel={COPY.linear.disconnect}
          destructive
          focusCancel
          onConfirm={(): void => {
            setConfirming(false);
            linear.disconnect();
          }}
          onCancel={(): void => setConfirming(false)}
          dataTestId={`${id}-disconnect-dialog`}
          confirmTestId={`${id}-disconnect-confirm`}
          cancelTestId={`${id}-disconnect-cancel`}
        />
      ) : null}
    </>
  );
}

/** Fixed copy around a name the person chose, which session replay masks. */
function Masked({
  parts,
  name,
}: {
  readonly parts: readonly [string, string];
  readonly name: string;
}): JSX.Element {
  return (
    <>
      {parts[0]}
      <span className={REPLAY_MASK_CLASS}>{name}</span>
      {parts[1]}
    </>
  );
}

/**
 * A Bot whose name has no letters or digits gets the fallback handle `bot`,
 * which every such Bot shares.
 */
function hasNoHandleOfItsOwn(botName: string): boolean {
  return !/[a-z0-9]/i.test(botName);
}

/** The Linear tab's line for a connection that isn't ready. */
export function linearStateLine(
  state: LinearConnectionState,
  setUp: boolean,
): ReactNode {
  switch (state.kind) {
    case 'signed_out':
      return COPY.linear.signedOut;
    case 'load_failed':
      return COPY.linear.loadFailed;
    case 'unavailable':
      return COPY.linear.unavailable;
    case 'not_paired':
      return COPY.linear.notPaired;
    case 'elsewhere':
      return <Masked parts={COPY.linear.elsewhere} name={state.computerName} />;
    case 'connecting':
      return COPY.linear.continueInBrowser;
    case 'needs_attention':
      return COPY.linear.needsAttention;
    case 'ask_admin':
      return state.workspaceName === '' ? (
        COPY.linear.askAdminAnyWorkspace
      ) : (
        <Masked parts={COPY.linear.askAdmin} name={state.workspaceName} />
      );
    case 'loading':
    case 'not_connected':
    case 'ready':
      return setUp ? COPY.linear.notConnectedNotice : COPY.setUpLine.linear;
  }
}

/**
 * The one button that moves a Linear connection forward: install (connect,
 * which continues to the app install for an admin), connect again, move
 * Linear to this computer after a confirm, or read again.
 */
export function LinearConnectAction({
  linear,
  id,
  inNotice,
}: {
  readonly linear: LinearTriggerConnection;
  readonly id: string;
  readonly inNotice: boolean;
}): JSX.Element | null {
  const [confirmingMove, setConfirmingMove] = useState(false);
  const { state } = linear;
  let label: string | null = null;
  let onClick = linear.connect;
  switch (state.kind) {
    case 'not_connected':
    case 'ask_admin':
      label = COPY.setUpAction.linear;
      break;
    case 'needs_attention':
      label = COPY.linear.connectAgain;
      break;
    case 'elsewhere':
      label = COPY.linear.connectHere;
      onClick = (): void => setConfirmingMove(true);
      break;
    case 'load_failed':
      label = COPY.linear.retry;
      onClick = linear.retry;
      break;
    case 'connecting':
      label = COPY.linear.cancel;
      onClick = linear.cancel;
      break;
    case 'signed_out':
      // The line says to log in first: the host's log-in when it has one
      // (CAN-10689), else Connect waits for a log-in made elsewhere.
      if (linear.signIn !== undefined) {
        label = COPY.linear.logIn;
        onClick = linear.signIn;
      } else label = COPY.setUpAction.linear;
      break;
    case 'loading':
      label = COPY.setUpAction.linear;
      break;
    default:
      break;
  }
  if (label === null) return null;
  const waits =
    state.kind === 'loading' ||
    (state.kind === 'signed_out' && linear.signIn === undefined);
  const testId =
    state.kind === 'connecting'
      ? `${id}-cancel`
      : onClick === linear.signIn
        ? `${id}-log-in`
        : `${id}-connect`;
  const button = inNotice ? (
    <NoticeButton
      busy={linear.starting}
      busyLabel={COPY.linear.connecting}
      disabled={waits}
      onClick={onClick}
      data-testid={testId}
    >
      {label}
    </NoticeButton>
  ) : (
    <Button
      variant="primary"
      size="compact"
      loading={linear.starting}
      loadingLabel={COPY.linear.connecting}
      disabled={linear.starting || waits}
      onClick={onClick}
      data-testid={testId}
    >
      {label}
    </Button>
  );
  if (state.kind !== 'elsewhere') return button;
  return (
    <>
      {button}
      {confirmingMove ? (
        <ConfirmDialog
          title={COPY.linear.moveTitle}
          message={
            <Masked parts={COPY.linear.moveBody} name={state.computerName} />
          }
          confirmLabel={COPY.linear.move}
          focusCancel
          onConfirm={(): void => {
            setConfirmingMove(false);
            linear.connect();
          }}
          onCancel={(): void => setConfirmingMove(false)}
          dataTestId={`${id}-move-dialog`}
          confirmTestId={`${id}-move-confirm`}
          cancelTestId={`${id}-move-cancel`}
        />
      ) : null}
    </>
  );
}

/**
 * The webhook URL as one line, as Settings → External agents shows a
 * command. It truncates to fit and shows in full on hover. A Bot whose URL
 * stopped working (regenerated elsewhere, or a save that failed) offers a
 * new one.
 */
function WebhookUrl({
  webhook,
  id,
}: {
  readonly webhook: BotWebhookHost;
  readonly id: string;
}): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const { url, failure } = webhook;
  let block: ReactNode;
  if (url === undefined)
    block = (
      <Skeleton
        loading
        label={COPY.webhookUrlLoading}
        testId={`${id}-url-loading`}
      >
        <div className="h-8" />
      </Skeleton>
    );
  else if (url === null)
    block = (
      <div className="flex items-center gap-2">
        <span className="text-xs fg-tertiary" data-testid={`${id}-url-none`}>
          {COPY.webhookUrlNone}
        </span>
        <Button
          variant="secondary"
          size="sm"
          onClick={webhook.rotate}
          data-testid={`${id}-url-create`}
        >
          {COPY.regenerateUrl}
        </Button>
      </div>
    );
  else
    block = (
      <Surface
        variant="sunken"
        corner="8"
        padding="compact"
        className="min-w-0"
      >
        <div className="flex min-w-0 items-center gap-2">
          <CodeBlock
            variant="bare"
            size="xs"
            wrap="none"
            tone="secondary"
            replay="block"
            overflow="hidden"
            className="min-w-0 flex-1"
            title={url}
            data-testid={`${id}-url`}
          >
            <span className="block truncate">{url}</span>
          </CodeBlock>
          <span className="flex shrink-0 items-center">
            <CopyButton
              value={url}
              ariaLabel={COPY.copyUrl}
              title={COPY.copyUrl}
              copiedLabel="Copied"
              dataTestId={`${id}-url-copy`}
            />
            <Tooltip label={COPY.regenerateUrl}>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={COPY.regenerateUrl}
                onClick={(): void => setConfirming(true)}
                data-testid={`${id}-url-regenerate`}
              >
                <RefreshIcon size="sm" aria-hidden="true" />
              </Button>
            </Tooltip>
          </span>
        </div>
      </Surface>
    );
  return (
    <div className="flex min-w-0 flex-col gap-1 pt-1">
      {block}
      {failure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid={`${id}-url-failure`}
        >
          {failure}
        </Notice>
      )}
      {confirming ? (
        <ConfirmDialog
          title={COPY.regenerateTitle}
          message={COPY.regenerateBody}
          confirmLabel={COPY.regenerate}
          focusCancel
          onConfirm={(): void => {
            setConfirming(false);
            webhook.rotate();
          }}
          onCancel={(): void => setConfirming(false)}
          dataTestId={`${id}-regenerate-dialog`}
          confirmTestId={`${id}-regenerate-confirm`}
          cancelTestId={`${id}-regenerate-cancel`}
        />
      ) : null}
    </div>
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

/**
 * The Telegram tab (CAN-10612, T6/T9): every state that isn't ready follows
 * the Linear tab's setup pattern (a centred heading, one line and one
 * primary button), each leading to the next: set up this computer, connect
 * Telegram, send Telegram here, turn it on here. Only when ready does the
 * Answer Telegram messages switch show, with a worked example and a quiet
 * Manage in Connections link. Read only (web Remote Control), the steps
 * show with no button.
 */
function TelegramSection({
  telegram,
  botName,
  readOnly,
  loadFailed,
  onRetry,
  computerSetup,
  appName,
  id,
}: {
  readonly telegram: BotTelegramTrigger;
  readonly botName: string;
  readonly readOnly: boolean;
  /** The Bot's settings couldn't be read, so the switch isn't known. */
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly computerSetup: ThisComputerSetup | null;
  readonly appName: string;
  readonly id: string;
}): JSX.Element | null {
  const [confirmingMove, setConfirmingMove] = useState(false);
  const { link } = telegram;
  // The confirm belongs to the step that asked; another step drops it.
  const canMove = link.kind === 'elsewhere' || link.kind === 'offline';
  if (confirmingMove && !canMove) setConfirmingMove(false);
  if (link.kind === 'loading' || link.kind === 'unavailable')
    return (
      <DelayedLoadingPlaceholder>
        <Skeleton loading label={COPY.loading} testId={`${id}-skeleton`}>
          <div className="min-h-64" />
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  if (link.kind === 'ready')
    return (
      <TelegramReady
        telegram={telegram}
        botName={botName}
        readOnly={readOnly}
        loadFailed={loadFailed}
        onRetry={onRetry}
        accountName={link.accountName}
        hereName={link.hereName}
        id={id}
      />
    );
  const step = telegramStep(telegram, botName, computerSetup, appName, () =>
    setConfirmingMove(true),
  );
  const otherName =
    (link.kind === 'elsewhere' || link.kind === 'offline') && !link.nameShared
      ? link.computerName
      : null;
  return (
    <div className="flex flex-col gap-4">
      <BotSourceIntro
        icon={SOURCE_GLYPHS.telegram}
        testId={`${id}-step-${link.kind}`}
        title={step.title}
        line={step.line}
        {...(readOnly || step.action === null
          ? {}
          : {
              action: (
                <Button
                  variant="primary"
                  size="compact"
                  loading={step.action.busy}
                  loadingLabel={step.action.busyLabel}
                  disabled={step.action.busy}
                  onClick={step.action.run}
                  data-testid={`${id}-step-action`}
                >
                  {step.action.label}
                </Button>
              ),
            })}
      />
      {readOnly || telegram.connect?.waiting !== true ? null : (
        <Button
          variant="link"
          onClick={telegram.connect.cancel}
          data-testid={`${id}-connect-cancel`}
        >
          {COPY.telegram.steps.cancel}
        </Button>
      )}
      {step.failure === null ? null : (
        <p
          className="text-xs fg-secondary"
          role="status"
          data-testid={`${id}-step-failure`}
        >
          {step.failure}
        </p>
      )}
      {confirmingMove && canMove && telegram.sendHere !== undefined ? (
        <ConfirmDialog
          title={COPY.telegram.steps.moveConfirmTitle}
          message={
            otherName === null ? (
              COPY.telegram.steps.moveConfirmBody(null)
            ) : (
              <span className={REPLAY_MASK_CLASS}>
                {COPY.telegram.steps.moveConfirmBody(otherName)}
              </span>
            )
          }
          confirmLabel={COPY.telegram.steps.moveConfirm}
          onConfirm={(): void => {
            setConfirmingMove(false);
            telegram.sendHere?.run();
          }}
          onCancel={(): void => setConfirmingMove(false)}
          dataTestId={`${id}-move-dialog`}
          confirmTestId={`${id}-move-confirm`}
          cancelTestId={`${id}-move-cancel`}
        />
      ) : null}
    </div>
  );
}

export interface TelegramStepView {
  readonly title: ReactNode;
  readonly line: ReactNode;
  readonly action: {
    readonly label: string;
    readonly run: () => void;
    readonly busy: boolean;
    readonly busyLabel?: string;
  } | null;
  readonly failure: string | null;
}

/**
 * The setup step a not-ready Telegram tab shows (T6); the New Bot setup's
 * step 4 shows the same step for Telegram (CAN-10623).
 */
export function telegramStep(
  telegram: BotTelegramTrigger,
  botName: string,
  computerSetup: ThisComputerSetup | null,
  appName: string,
  askMove: () => void,
): TelegramStepView {
  const { link, onOpenConnections, turnOn, connect, sendHere } = telegram;
  const S = COPY.telegram.steps;
  const manage =
    onOpenConnections === undefined
      ? null
      : { label: S.manage, run: onOpenConnections, busy: false };
  switch (link.kind) {
    case 'not_set_up': {
      const phase = computerSetup?.phase;
      const failed = phase?.kind === 'failed' && phase.source === 'telegram';
      return {
        title: COPY.notSetUp.telegram,
        line: S.notSetUpLine,
        action:
          computerSetup === null
            ? null
            : {
                label: failed
                  ? COPY.thisComputer.retry
                  : COPY.thisComputer.action,
                run: (): void => computerSetup.start('telegram'),
                busy: phase?.kind === 'running',
                busyLabel: COPY.thisComputer.busy,
              },
        failure: failed
          ? thisComputerSetupFailedText(phase.reason, appName)
          : null,
      };
    }
    case 'not_connected':
      return {
        title: S.connectTitle,
        line:
          connect?.waiting === true ? (
            S.connectWaiting
          ) : (
            <>
              {S.connectLine[0]}
              <span className={REPLAY_MASK_CLASS}>{botName}</span>
              {S.connectLine[1]}
            </>
          ),
        action:
          connect === undefined
            ? manage
            : {
                label: connect.failed ? COPY.telegram.retry : S.connect,
                run: connect.run,
                busy: connect.busy || connect.waiting,
                busyLabel: connect.waiting ? S.waiting : S.connecting,
              },
        failure: connect?.failed === true ? S.connectFailed : null,
      };
    case 'elsewhere':
    case 'offline':
      return {
        title: link.nameShared ? (
          S.elsewhereShared
        ) : (
          <>
            {S.elsewhereNamed[0]}
            <span className={REPLAY_MASK_CLASS}>{link.computerName}</span>
          </>
        ),
        line:
          link.hereName === null ? (
            <>
              {S.elsewhereLine[0]}
              <span className={REPLAY_MASK_CLASS}>{botName}</span>
              {S.elsewhereLine[1]}
            </>
          ) : (
            <>
              <span className={REPLAY_MASK_CLASS}>{botName}</span>
              {S.elsewhereControlled[0]}
              <span className={REPLAY_MASK_CLASS}>{link.hereName}</span>
              {S.elsewhereControlled[1]}
            </>
          ),
        action:
          sendHere === undefined
            ? manage
            : {
                label: sendHere.failed ? COPY.telegram.retry : S.sendHere,
                run: askMove,
                busy: sendHere.busy,
                busyLabel: S.sending,
              },
        failure: sendHere?.failed === true ? S.moveFailed : null,
      };
    case 'not_listening':
      return {
        title: S.pausedHereTitle,
        line: S.pausedHereLine,
        action:
          turnOn === undefined
            ? manage
            : {
                label: turnOn.failed
                  ? COPY.telegram.retry
                  : COPY.telegram.turnOn,
                run: turnOn.run,
                busy: turnOn.busy,
                busyLabel: COPY.telegram.turningOn,
              },
        failure:
          turnOn?.failed === true
            ? messagingListenSaveFailedText('telegram')
            : null,
      };
    case 'paused':
      return {
        title: S.pausedTitle,
        line: MESSAGING_PAUSED_TEXT,
        action: manage,
        failure: null,
      };
    case 'needs_attention':
      return {
        title: S.attentionTitle,
        line: (
          <span className={REPLAY_MASK_CLASS}>
            {telegramAttentionText(
              link.link.attentionReason,
              link.link.computer.name,
            )}
          </span>
        ),
        action: manage,
        failure: null,
      };
    case 'channel_unavailable':
      return {
        title: S.unavailableTitle,
        line: messagingChannelUnavailableText('telegram'),
        action: null,
        failure: null,
      };
    case 'unknown_computer':
      return {
        title: S.unknownTitle,
        line: (
          <>
            {COPY.telegram.unknownComputer[0]}
            <TelegramAccount name={link.accountName} />
            {COPY.telegram.unknownComputer[1]}
          </>
        ),
        action: manage,
        failure: null,
      };
    case 'load_failed':
    default:
      return {
        title: S.loadFailedTitle,
        line: COPY.telegram.loadFailed,
        action: {
          label: COPY.telegram.retry,
          run: telegram.onRetry,
          busy: false,
        },
        failure: null,
      };
  }
}

/** Ready: the switch, a worked example (T9), and Manage in Connections. */
function TelegramReady({
  telegram,
  botName,
  readOnly,
  loadFailed,
  onRetry,
  accountName,
  hereName,
  id,
}: {
  readonly telegram: BotTelegramTrigger;
  readonly botName: string;
  readonly readOnly: boolean;
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly accountName: string;
  readonly hereName: string | null;
  readonly id: string;
}): JSX.Element {
  const { onAnswersChange, answers, onOpenConnections } = telegram;
  const bot = telegram.botUsername.trim();
  const S = COPY.telegram.steps;
  const handle =
    bot === '' ? (
      S.theBot
    ) : (
      <CopyText text={`@${bot}`} testId={`${id}-chip-bot`} />
    );
  return (
    <Stack gap="section">
      {loadFailed && answers === null ? (
        <ErrorState
          space="panel"
          message={COPY.loadFailed}
          onRetry={onRetry}
          testId={`${id}-load-error`}
          retryTestId={`${id}-load-retry`}
        />
      ) : null}
      <SettingsRowsSection dataTestId={`${id}-section`}>
        <EventToggleRow
          name={COPY.telegram.answer}
          line={
            <>
              {S.messageIntro}
              {handle}:
            </>
          }
          checked={answers === true}
          disabled={
            readOnly ||
            onAnswersChange === undefined ||
            typeof answers !== 'boolean'
          }
          onChange={(on): void => onAnswersChange?.(on)}
          testId={`${id}-answers`}
        >
          <div
            className="flex flex-col gap-1.5 pt-2 text-xs fg-secondary"
            data-testid={`${id}-example`}
          >
            <span className="flex flex-wrap items-center gap-1.5">
              <CopyText
                text={`${botName}${S.exampleHi}`}
                testId={`${id}-chip-hi`}
              />
              <span aria-hidden>→</span>
              <span>
                <span className={REPLAY_MASK_CLASS}>{botName}</span>
                {S.exampleReplies}
              </span>
            </span>
            <span className="flex flex-wrap items-center gap-1.5">
              <CopyText text={S.exampleNext} testId={`${id}-chip-next`} />
              <span aria-hidden>→</span>
              <span>
                <span className={REPLAY_MASK_CLASS}>{botName}</span>
                {S.exampleKeeps}
              </span>
            </span>
            <span>
              {S.groupIntro}
              {bot === '' ? S.theBot : `@${bot}`}
              {S.groupOutro}
            </span>
          </div>
          {answers === 'unknown' ? (
            <p
              className="pt-1 text-xs fg-tertiary"
              data-testid={`${id}-answers-unknown`}
            >
              {COPY.telegram.answersUnknown}
            </p>
          ) : null}
        </EventToggleRow>
      </SettingsRowsSection>
      <div className="flex flex-wrap items-baseline gap-x-1 text-xs fg-tertiary">
        <p data-testid={`${id}-status`}>
          {COPY.telegram.ready[0]}
          <TelegramAccount name={accountName} />
          {COPY.telegram.ready[1]}
          {hereName === null ? (
            COPY.telegram.thisComputer
          ) : (
            <span className={REPLAY_MASK_CLASS}>{hereName}</span>
          )}
          .
        </p>
        {onOpenConnections === undefined ? null : (
          <Button
            variant="link"
            onClick={onOpenConnections}
            data-testid={`${id}-manage`}
          >
            {S.manage}
          </Button>
        )}
      </div>
    </Stack>
  );
}

/** The Telegram account's name, kept out of session replay. */
function TelegramAccount({ name }: { readonly name: string }): JSX.Element {
  return (
    <span className={REPLAY_BLOCK_CLASS}>
      {name === '' ? TELEGRAM_UNNAMED_ACCOUNT_PHRASE : name}
    </span>
  );
}

/**
 * Keeps the Bot's default Linear label made sure of while the Triggers tab
 * is open (CAN-10221 C4), wherever its switches are: the table's, or a
 * dialog's. Renders nothing.
 */
export function BotLinearLabelKeeper({
  linear,
  triggers,
  botName,
}: {
  readonly linear: LinearTriggerConnection | undefined;
  readonly triggers: BotTriggersShown | null;
  readonly botName: string;
}): null {
  useEnsureDefaultLinearLabel(linear, triggers?.linear ?? null, botName);
  return null;
}

/** A dialog's footer: its actions, right-aligned. */
function DialogActions({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return <div className="flex justify-end gap-2 pt-2">{children}</div>;
}

const LINE_EVENT_KINDS: readonly BotTriggerEventKind<EventsTabSource>[] = [
  ...BOT_TRIGGER_EVENT_KINDS.linear,
  ...BOT_TRIGGER_EVENT_KINDS.github,
  ...BOT_TRIGGER_EVENT_KINDS.webhook,
];

function eventName(kind: string): string {
  const names: Readonly<Record<string, string>> = COPY.events;
  return names[kind] ?? kind;
}

/** An event's muted line in New trigger, as the source's switch shows it. */
function addEventLine(
  props: BotTriggersPanelProps,
  source: TriggersTabSource,
  kind: string,
  label: string,
  id: string,
): ReactNode {
  if (source === 'gmail') return COPY.gmail.addLine;
  const known = LINE_EVENT_KINDS.find((k) => k === kind);
  return known === undefined ? null : eventLine(known, props, label, id);
}

/**
 * Whether New trigger for `source` shows its step first: Gmail and the
 * webhook not set up (Turn on, Create URL), Linear not connected here (or
 * this computer not set up for it), GitHub with no pinned project, or a
 * source this computer can't say anything about.
 */
function addNeedsStep(
  props: BotTriggersPanelProps,
  triggers: BotTriggersShown,
  source: TriggersTabSource,
): boolean {
  const settings = triggers[source];
  if (settings === undefined) return true;
  if (settings !== null) return false;
  switch (source) {
    case 'gmail':
    case 'webhook':
      return true;
    case 'linear':
      return props.linear !== undefined && props.linear.state.kind !== 'ready';
    case 'github':
      return !props.hasPinnedProjects;
  }
}

/**
 * New trigger for one source (CAN-10654): checkboxes for the events not on
 * yet, then Add. A source that needs a step first shows that step instead;
 * once it is done the events show. Add hands the picked events to the
 * host, which plans the writes from the saved settings
 * (`planBotTriggerAdd`). Everything already on: says so, with Close.
 */
export function BotTriggerAddPanel(
  props: BotTriggersPanelProps & {
    readonly source: TriggersTabSource;
    readonly onAdd: (picked: readonly string[]) => void;
    readonly onDone: () => void;
  },
): JSX.Element {
  const { source, triggers, onAdd, onDone, botName } = props;
  const prefix = `${props.testIdPrefix}-trigger-add-${source}`;
  const [picked, setPicked] = useState<readonly string[]>([]);
  // Whether the source wasn't set up when this dialog first read it: its
  // step (Turn on, Create URL) then sets it up here, and that's done.
  const [setUpHere, setSetUpHere] = useState<boolean | null>(null);
  if (setUpHere === null && triggers !== null && !props.loadFailed)
    setSetUpHere(triggers[source] === null);
  const settings = triggers?.[source];
  const events: Readonly<Record<string, boolean>> = settings?.events ?? {};
  const kinds: readonly string[] = BOT_TRIGGER_EVENT_KINDS[source];
  const options = kinds.filter((kind) => events[kind] !== true);
  const doneHere =
    setUpHere === true &&
    settings !== null &&
    settings !== undefined &&
    options.length === 0;
  // Set up here with nothing left to pick: its row is in the table. The
  // webhook stays open on its new URL.
  useEffect(() => {
    if (doneHere && source !== 'webhook') onDone();
  }, [doneHere, onDone, source]);
  if (
    props.loadFailed ||
    triggers === null ||
    addNeedsStep(props, triggers, source)
  )
    return <BotTriggersPanel {...props} only={source} />;
  const label = triggers.linear?.label ?? defaultBotTriggerLabel(botName);
  const content =
    options.length === 0 ? (
      <Stack gap="section">
        {source === 'webhook' && props.webhook !== undefined ? (
          <div className="flex flex-col gap-1">
            {doneHere ? (
              <p className="text-s fg-secondary">
                {eventLine('call', props, label, prefix)}
              </p>
            ) : null}
            <WebhookUrl webhook={props.webhook} id={prefix} />
          </div>
        ) : null}
        {doneHere ? null : (
          <p className="text-s fg-tertiary" data-testid={`${prefix}-all-added`}>
            {COPY.allAdded(COPY.sources[source])}
          </p>
        )}
        <DialogActions>
          <Button
            variant="secondary"
            size="compact"
            onClick={onDone}
            data-testid={`${prefix}-close`}
          >
            {COPY.close}
          </Button>
        </DialogActions>
      </Stack>
    ) : (
      <Stack gap="section">
        <div className="flex flex-col gap-1" data-testid={`${prefix}-options`}>
          {options.map((kind) => (
            <ChoiceField
              key={kind}
              layout="row"
              checked={picked.includes(kind)}
              onChange={(event): void => {
                const on = event.currentTarget.checked;
                setPicked((before) =>
                  on ? [...before, kind] : before.filter((k) => k !== kind),
                );
              }}
              label={eventName(kind)}
              description={addEventLine(
                props,
                source,
                kind,
                label,
                `${prefix}-${kind}`,
              )}
              data-testid={`${prefix}-${kind}`}
            />
          ))}
        </div>
        <DialogActions>
          <Button
            variant="secondary"
            size="compact"
            onClick={onDone}
            data-testid={`${prefix}-cancel`}
          >
            {COPY.cancel}
          </Button>
          <Button
            variant="primary"
            size="compact"
            disabled={picked.length === 0}
            onClick={(): void => {
              onAdd(picked);
              onDone();
            }}
            data-testid={`${prefix}-add`}
          >
            {COPY.add(picked.length)}
          </Button>
        </DialogActions>
      </Stack>
    );
  return <BotTriggersPanel {...props} only={source} setUpContent={content} />;
}

/** A trigger whose Edit has options of its own (GitHub has none). */
export type BotTriggerEditSource = 'linear' | 'gmail' | 'webhook';

/** One trigger's options as saved now: what its Edit shows. */
export type BotTriggerEditTarget =
  | { readonly source: 'linear'; readonly label: string | null }
  | {
      readonly source: 'gmail';
      readonly settings: BotGmailTriggerShown;
      readonly gmail: BotGmailTrigger;
    }
  | { readonly source: 'webhook' };

/**
 * What a row's Edit shows, from what is read now; `null` once the source
 * is gone (removed here or in another window), so the host closes it.
 */
export function botTriggerEditTarget(
  input: {
    readonly triggers: BotTriggersShown | null;
    readonly gmail?: BotGmailTrigger;
  },
  source: BotTriggerEditSource,
): BotTriggerEditTarget | null {
  const { triggers } = input;
  if (triggers === null) return null;
  switch (source) {
    case 'linear':
      return triggers.linear === null
        ? null
        : { source, label: triggers.linear.label };
    case 'gmail':
      return triggers.gmail === null ||
        triggers.gmail === undefined ||
        input.gmail === undefined
        ? null
        : { source, settings: triggers.gmail, gmail: input.gmail };
    case 'webhook':
      return triggers.webhook === null ? null : { source };
  }
}

/**
 * Edit one trigger (CAN-10654): only its own options, under its source's
 * status. Linear: the label that hands an issue over (Save / Cancel).
 * Gmail: its filters, each saved as it changes. Webhook: its URL, to copy
 * or regenerate.
 */
export function BotTriggerEditPanel(
  props: BotTriggersPanelProps & {
    readonly target: BotTriggerEditTarget;
    readonly onDone: () => void;
  },
): JSX.Element {
  const { target, onDone } = props;
  const prefix = `${props.testIdPrefix}-trigger-edit-${target.source}`;
  const close = (
    <DialogActions>
      <Button
        variant="secondary"
        size="compact"
        onClick={onDone}
        data-testid={`${prefix}-close`}
      >
        {COPY.close}
      </Button>
    </DialogActions>
  );
  let content: ReactNode;
  switch (target.source) {
    case 'linear':
      content = (
        <LinearLabelEdit
          choice={linearLabelChoice(props, target.label)}
          onDone={onDone}
          prefix={prefix}
        />
      );
      break;
    case 'gmail':
      content = (
        <Stack gap="section">
          <GmailTriggerSection
            settings={target.settings}
            gmail={target.gmail}
            readOnly={props.readOnly !== undefined}
            onChange={props.onChange}
            id={prefix}
            filtersOnly
          />
          {close}
        </Stack>
      );
      break;
    case 'webhook':
      content = (
        <Stack gap="section">
          {props.webhook === undefined ? (
            <p
              className="text-s fg-tertiary"
              data-testid={`${prefix}-available-soon`}
            >
              {COPY.webhookAvailableSoon}
            </p>
          ) : (
            <WebhookUrl webhook={props.webhook} id={prefix} />
          )}
          {close}
        </Stack>
      );
      break;
  }
  return (
    <BotTriggersPanel {...props} only={target.source} setUpContent={content} />
  );
}

/** Linear's Edit: the label choices, saved only on Save. */
function LinearLabelEdit({
  choice,
  onDone,
  prefix,
}: {
  readonly choice: LabelChoice;
  readonly onDone: () => void;
  readonly prefix: string;
}): JSX.Element {
  const [label, setLabel] = useState(choice.current);
  return (
    <Stack gap="section">
      <div className="flex flex-col gap-1" data-testid={`${prefix}-labels`}>
        <span className="text-s fg-secondary">{COPY.labelPicker}</span>
        {choice.options.map((option, index) => (
          <ChoiceField
            key={option}
            kind="radio"
            layout="row"
            name={`${prefix}-label`}
            checked={label === option}
            onChange={(): void => setLabel(option)}
            label={<span className={REPLAY_MASK_CLASS}>{option}</span>}
            data-testid={`${prefix}-label-option-${index}`}
          />
        ))}
      </div>
      <DialogActions>
        <Button
          variant="secondary"
          size="compact"
          onClick={onDone}
          data-testid={`${prefix}-cancel`}
        >
          {COPY.cancel}
        </Button>
        <Button
          variant="primary"
          size="compact"
          disabled={label === choice.current}
          onClick={(): void => {
            choice.onPick(label);
            onDone();
          }}
          data-testid={`${prefix}-save`}
        >
          {COPY.save}
        </Button>
      </DialogActions>
    </Stack>
  );
}
