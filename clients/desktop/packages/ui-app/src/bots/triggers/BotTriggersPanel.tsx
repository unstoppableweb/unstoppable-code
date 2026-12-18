'use client';

/**
 * A custom Bot's Triggers tab (CAN-10216): what starts the Bot from Linear,
 * GitHub or a webhook, after the Bot's Slack settings when the host shows
 * them (CAN-10305). Presentational: the host reads and saves the Bot's
 * triggers and passes each change on.
 *
 * Patterns it reuses:
 * - One tab per source, navigation only: `SegmentedControl` with
 *   `semantics="tabs"`, as Settings → Memory's mode switch.
 * - A source not set up is a small `EmptyState`: one line, one button.
 * - Each event is a settings toggle row with one muted line, as Bot
 *   settings' "Always allow Bot changes" (`SettingsRowsRow` + `ToggleSwitch`).
 * - Text to type or apply elsewhere is a shared `Chip`: click to copy.
 * - The webhook's URL (CAN-10218) sits in its row as Settings → External
 *   agents shows a command: a sunken `Surface` with a bare `CodeBlock`, a
 *   `CopyButton` and Regenerate behind a confirm. The host creates, reads and
 *   removes it (`webhook`); a host without it says the URL is available soon.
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
  CodeBlock,
  ConfirmDialog,
  CopyButton,
  CopyStatusRegion,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  Notice,
  NoticeButton,
  SegmentedControl,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
  Stack,
  Surface,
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
  RefreshIcon,
  SlackIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_TRIGGERS_COPY as COPY } from '../bots-copy';
import {
  useEnsureDefaultLinearLabel,
  type LinearConnectionState,
  type LinearTriggerConnection,
} from './linear-connection';
import { SLACK_INTEREST_COPY } from '../../orchestrator/SlackInterestTermsPanel';
import {
  readLastTriggersTab,
  rememberTriggersTab,
  TRIGGERS_SUB_TABS,
  type TriggersSubTab,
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
   * The Bot's Slack settings, the first tab (CAN-10305); absent or `null`
   * while Slack isn't shown for this Bot, so there is no Slack tab.
   */
  readonly slack?: ReactNode;
  readonly testIdPrefix: string;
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
}

const SOURCE_GLYPHS = {
  slack: SlackIcon,
  linear: LinearIcon,
  github: GitHubIcon,
  webhook: HookIcon,
} as const;

function sourceGlyph(source: TriggersSubTab): JSX.Element {
  const Glyph = SOURCE_GLYPHS[source];
  return <Glyph size="sm" className="fg-secondary" aria-hidden="true" />;
}

export function BotTriggersPanel(props: BotTriggersPanelProps): JSX.Element {
  const { botId, triggers, loadFailed, failure, onRetry, testIdPrefix } = props;
  const prefix = `${testIdPrefix}-triggers`;
  const slack = props.slack ?? null;
  const [chosen, setTab] = useState<TriggersSubTab>(() =>
    readLastTriggersTab(botId),
  );
  const [shownBot, setShownBot] = useState(botId);
  if (shownBot !== botId) {
    setShownBot(botId);
    setTab(readLastTriggersTab(botId));
  }
  // Slack chosen but not shown (Slack off here): Linear, without forgetting
  // the choice.
  const tab: TriggersSubTab =
    chosen === 'slack' && slack === null ? 'linear' : chosen;
  const tabs = TRIGGERS_SUB_TABS.filter(
    (option) => option !== 'slack' || slack !== null,
  );
  const [removing, setRemoving] = useState<BotTriggerSource | null>(null);
  const setUp = tab !== 'slack' && triggers !== null && triggers[tab] !== null;
  useEnsureDefaultLinearLabel(
    props.linear,
    triggers?.linear ?? null,
    props.botName,
  );

  let body: ReactNode;
  if (tab === 'slack') {
    body = slack;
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
            options={tabs.map((option) => ({
              value: option,
              label:
                option === 'slack'
                  ? SLACK_INTEREST_COPY.tab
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
        {failure === null || tab === 'slack' ? null : (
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

/** A tab whose source isn't set up: one line and one button. */
function SetUpSource({
  source,
  botName,
  hasPinnedProjects,
  onChange,
  webhook,
  prefix,
  ...rest
}: BotTriggersPanelProps & {
  readonly source: BotTriggerSource;
  readonly prefix: string;
}): JSX.Element {
  const linear = source === 'linear' ? rest.linear : undefined;
  if (linear !== undefined && linear.state.kind !== 'ready')
    return (
      <div className="flex min-h-64 flex-col items-center justify-center gap-4">
        <EmptyState
          testId={`${prefix}-${source}-empty`}
          art={SOURCE_GLYPHS[source]}
          title={COPY.notSetUp[source]}
          subtitle={linearStateLine(linear.state, rest.linearAppUser, false)}
          inset="none"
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
  const line = noPins ? COPY.setUpLine.githubNoPins : COPY.setUpLine[source];
  // Create URL asks the host for the URL; the host saves the webhook with it.
  const createUrl = source === 'webhook' ? webhook : undefined;
  return (
    <div className="flex min-h-64 flex-col items-center justify-center gap-2">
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
            onClick={(): void => {
              if (createUrl !== undefined) createUrl.rotate();
              else
                onChange(
                  source === 'linear'
                    ? {
                        op: 'setUp',
                        source,
                        label: defaultBotTriggerLabel(botName),
                      }
                    : { op: 'setUp', source },
                );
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
  const linear = source === 'linear' ? props.linear : undefined;
  const section = (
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
          {source !== 'webhook' ? null : props.webhook === undefined ? (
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
  if (
    linear === undefined ||
    linear.state.kind === 'ready' ||
    linear.state.kind === 'loading'
  )
    return section;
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
        {linearStateLine(linear.state, props.linearAppUser, true)}
      </Notice>
      {section}
    </Stack>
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
function linearStateLine(
  state: LinearConnectionState,
  appUser: string,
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
        COPY.linear.askAdminAnyWorkspace(appUser)
      ) : (
        <Masked
          parts={COPY.linear.askAdmin(appUser)}
          name={state.workspaceName}
        />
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
function LinearConnectAction({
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
    case 'loading':
      label = COPY.setUpAction.linear;
      break;
    default:
      break;
  }
  if (label === null) return null;
  const busy = linear.starting || state.kind === 'loading';
  const testId = `${id}-connect`;
  const button = inNotice ? (
    <NoticeButton
      busy={linear.starting}
      busyLabel={COPY.linear.connecting}
      disabled={state.kind === 'loading'}
      onClick={onClick}
      data-testid={testId}
    >
      {label}
    </NoticeButton>
  ) : (
    <Button
      variant="secondary"
      size="compact"
      loading={linear.starting}
      loadingLabel={COPY.linear.connecting}
      disabled={busy}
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
