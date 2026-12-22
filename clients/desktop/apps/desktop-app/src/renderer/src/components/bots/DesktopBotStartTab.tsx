/**
 * A Bot's Triggers tab on desktop (CAN-10653, CAN-10654): the table of what
 * starts the Bot, its New trigger and Edit dialogs, its schedules and its
 * Slack settings. Shared by a custom Bot's settings and the default Bot's
 * (CAN-10646), so both offer the same triggers in the same way.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  BotGmailTriggerSettings,
  BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BOT_SCHEDULES_COPY,
  BOT_TRIGGERS_COPY,
  BotLinearLabelKeeper,
  BotTriggerAddPanel,
  BotTriggerEditPanel,
  BotTriggersFailure,
  BotTriggersPanel,
  BotTriggersTable,
  botTriggerEditTarget,
  botTriggerKindName,
  botTriggerRows,
  planBotTriggerAdd,
  planBotTriggerDelete,
  useBotGmailStatus,
  type BotGmailStatusHost,
  type BotGmailTrigger,
  type BotTelegramTrigger,
  type BotTriggerEditSource,
  type BotTriggerKind,
  type BotTriggersPanelProps,
  type BotTriggersPinProject,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import {
  DialogModal,
  ErrorState,
  Notice,
  Stack,
} from '@canopy/ui-shared/components';
import { useBotPinProject } from '@/components/bots/useBotPinProject';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';
import { DesktopMessagingAppsProvider } from '@/components/settings/hosted/DesktopMessagingAppsSettings';
import { WorkspaceDropdown } from '@/components/shared/WorkspaceDropdown';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import { useDesktopThisDeviceId } from '@/hooks/useDesktopThisDeviceId';
import { requestBotModeReview } from '@/lib/bots/bot-mode-review';
import { openBotModeImpactSchedule } from '@/lib/bots/bot-mode-schedule-impact';
import { useDesktopBotComputerSetup } from '@/lib/bots/desktop-bot-computer-setup';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import {
  useDesktopBotSchedules,
  type DesktopBotSchedules,
} from '@/lib/bots/desktop-bot-schedules';
import {
  readSavedDesktopBotTriggers,
  useDesktopBotTriggers,
  useDesktopBotTriggersEnabled,
} from '@/lib/bots/desktop-bot-triggers';
import { useDesktopBotWebhook } from '@/lib/bots/desktop-bot-webhook';
import { DesktopBotModeImpact } from './DesktopBotModeReviewHost';
import { DesktopBotPausedNotice } from './DesktopBotPausedNotice';
import { DesktopLinearConnection } from './DesktopLinearConnection';
import { desktopSignedOutLinearConnection } from '@/lib/bots/desktop-linear-log-in';
import { DesktopTelegramTrigger } from './DesktopTelegramTrigger';

/** New trigger's dialog for one source, or a row's Edit; `null` when closed. */
type TriggerDialog =
  | {
      readonly mode: 'add';
      readonly source: Exclude<BotTriggerKind, 'schedule'>;
    }
  | {
      readonly mode: 'edit';
      readonly source: BotTriggerEditSource;
      readonly kind: string;
    };

/** What New trigger offers on desktop; Telegram where it's offered here. */
const NEW_KINDS: readonly BotTriggerKind[] = [
  'schedule',
  'github',
  'linear',
  'gmail',
  'webhook',
];

function eventName(kind: string): string {
  const names: Readonly<Record<string, string>> = BOT_TRIGGERS_COPY.events;
  return names[kind] ?? kind;
}

/**
 * CAN-10216: a Bot's Triggers tab (the default Bot's too, CAN-10646),
 * read from and saved to its settings at once: the table of what starts
 * the Bot (CAN-10653), and its dialogs (CAN-10654): New trigger for one
 * source, and a row's Edit. GitHub events come from the pinned projects; a
 * source not set up shows what the Bot's template suggests (CAN-10493). The
 * Bot's Slack settings sit under the table. Mounted keyed by the Bot, so
 * nothing carries over to another Bot.
 */
function BotTriggersTab({
  botId,
  botName,
  hasPinnedProjects,
  repositories,
  slack,
  pinProject,
  schedules,
}: {
  readonly botId: string;
  readonly botName: string;
  readonly hasPinnedProjects: boolean;
  /** The Bot's schedules: rows of the same table. */
  readonly schedules: DesktopBotSchedules;
  /** Turn on's inline project picker for a source that needs a pin. */
  readonly pinProject?: BotTriggersPinProject;
  readonly repositories: readonly string[];
  /** The Bot's Slack settings, under the table (CAN-10305). */
  readonly slack: ReactNode | null;
}): JSX.Element {
  const state = useDesktopBotTriggers(botId);
  const thisComputer = useDesktopBotComputerSetup();
  const webhook = useDesktopBotWebhook(
    botId,
    state.triggers?.webhook?.webhookId ?? null,
    state.change,
  );
  const canopy = useOptionalCanopyClient();
  const gmail = useDesktopGmailTrigger(
    canopy?.capabilities.bots === true ? canopy.bots : undefined,
    state.triggers?.gmail,
  );
  const accountId = useCanopyCloudAccountId();
  const client =
    canopy?.capabilities.accountOrganizationSettings === true
      ? (canopy.settings ?? null)
      : null;
  const thisDeviceId = useDesktopThisDeviceId();
  const [dialog, setDialog] = useState<TriggerDialog | null>(null);
  // An Edit shows the trigger as read now; once it's gone (deleted here or
  // in another window) the dialog closes.
  const editTarget =
    dialog?.mode === 'edit'
      ? botTriggerEditTarget({ triggers: state.triggers, gmail }, dialog.source)
      : null;
  if (dialog?.mode === 'edit' && editTarget === null) setDialog(null);
  const close = (): void => setDialog(null);
  // A trigger shown here keeps its row while it's off, until the tab
  // closes; one deleted here doesn't.
  const [shownIds, setShownIds] = useState<ReadonlySet<string>>(new Set());
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(new Set());
  const forget = (id: string): void => {
    setDeletedIds((before) => new Set([...before, id]));
    setShownIds((before) => {
      const next = new Set(before);
      next.delete(id);
      return next;
    });
  };
  // What this window shows when a Delete's saved read answers.
  const shownTriggers = useRef(state.triggers);
  useEffect(() => {
    shownTriggers.current = state.triggers;
  }, [state.triggers]);
  const deleteEvent = (source: BotTriggerSource, kind: string): void => {
    forget(`${source}-${kind}`);
    // Planned from the saved settings read now, not from this render.
    void readSavedDesktopBotTriggers(botId).then((saved) => {
      const plan = planBotTriggerDelete({
        saved,
        shown: shownTriggers.current,
        source,
        kind,
        webhookRevocable: webhook !== undefined,
      });
      if (plan.kind === 'turnOff' || plan.kind === 'remove')
        state.change(plan.change);
      else if (plan.kind === 'revokeWebhook') webhook?.remove();
    });
  };
  // A deleted trigger added again shows again.
  const addEvents = (
    source: BotTriggerSource,
    picked: readonly string[],
  ): void => {
    setDeletedIds((before) => {
      const next = new Set(before);
      for (const kind of picked) next.delete(`${source}-${kind}`);
      return next;
    });
    state.changePlanned((saved) =>
      planBotTriggerAdd({ saved, source, picked, botName }),
    );
  };
  const rows = botTriggerRows({
    schedules:
      schedules.schedules.status === 'ok' ? schedules.schedules.rows : null,
    timeZone: schedules.timeZone,
    now: schedules.now,
    scheduleActions: schedules.actions,
    pendingScheduleIds: schedules.pendingIds,
    triggers: state.triggers,
    onTriggerChange: state.change,
    onDeleteEvent: deleteEvent,
    onEditEvent: (source, kind): void => {
      // GitHub's only option is the Bot's pinned projects (General).
      if (source !== 'github') setDialog({ mode: 'edit', source, kind });
    },
    shownIds,
    repositories,
    answersTelegram: state.answersTelegram === true,
    onTelegram: state.setAnswersTelegram,
    onDeleteTelegram: (): void => {
      forget('telegram');
      state.setAnswersTelegram(false);
    },
  });
  const rowIds = rows.map((row) => row.id).join(' ');
  useEffect(() => {
    setShownIds((before) => {
      const ids = rowIds
        .split(' ')
        .filter((id) => !before.has(id) && !deletedIds.has(id));
      return ids.length === 0 ? before : new Set([...before, ...ids]);
    });
  }, [rowIds, deletedIds]);
  const panelProps = (
    linear: LinearTriggerConnection,
    telegram: BotTelegramTrigger | undefined,
  ): BotTriggersPanelProps => ({
    botId,
    botName,
    triggers: state.triggers,
    loadFailed: state.loadFailed,
    failure: state.failure,
    onRetry: state.retry,
    onChange: state.change,
    hasPinnedProjects,
    ...(pinProject === undefined ? {} : { pinProject }),
    repositories,
    linear,
    webhook,
    thisComputer,
    ...(telegram === undefined ? {} : { telegram }),
    gmail,
    createdFromTemplate: state.createdFromTemplate,
    testIdPrefix: 'bot-settings',
  });
  const dialogBody = (
    open: TriggerDialog,
    props: BotTriggersPanelProps,
  ): JSX.Element | null => {
    if (open.mode === 'edit')
      return editTarget === null ? null : (
        <BotTriggerEditPanel {...props} target={editTarget} onDone={close} />
      );
    if (open.source === 'telegram')
      return <BotTriggersPanel {...props} only="telegram" />;
    const source = open.source;
    return (
      <BotTriggerAddPanel
        {...props}
        source={source}
        onAdd={(picked): void => addEvents(source, picked)}
        onDone={close}
      />
    );
  };
  const tab = (
    linear: LinearTriggerConnection,
    telegram?: BotTelegramTrigger,
  ): JSX.Element => {
    // Telegram is offered once its read says it can start this Bot here,
    // and only for a Bot with an Answer Telegram switch (CAN-10646: not the
    // default Bot, which answers every Telegram message no other Bot takes).
    const telegramOffered =
      state.hasTelegramSwitch === true &&
      telegram !== undefined &&
      telegram.link.kind !== 'unavailable' &&
      telegram.link.kind !== 'loading';
    const body =
      dialog === null ? null : dialogBody(dialog, panelProps(linear, telegram));
    return (
      <Stack gap="section">
        <BotLinearLabelKeeper
          linear={linear}
          triggers={state.triggers}
          botName={botName}
        />
        {state.loadFailed ? (
          <ErrorState
            space="panel"
            message={BOT_TRIGGERS_COPY.loadFailed}
            onRetry={state.retry}
            testId="bot-settings-triggers-load-error"
            retryTestId="bot-settings-triggers-retry"
          />
        ) : null}
        <BotTriggersFailure
          failure={state.failure}
          testId="bot-settings-triggers-failure"
        />
        {/* A failed URL change from a row's Delete; a dialog shows its own. */}
        {dialog !== null || (webhook?.failure ?? null) === null ? null : (
          <Notice
            intent="attention"
            announcement="assertive"
            data-testid="bot-settings-triggers-webhook-failure"
          >
            {webhook?.failure}
          </Notice>
        )}
        <BotTriggersTable
          rows={rows}
          newKinds={telegramOffered ? [...NEW_KINDS, 'telegram'] : NEW_KINDS}
          onNew={(kind): void => {
            if (kind === 'schedule') schedules.actions.create();
            else setDialog({ mode: 'add', source: kind });
          }}
          testIdPrefix="bot-settings"
        />
        {slack}
        {dialog === null || body === null ? null : (
          <DialogModal
            onClose={close}
            title={
              dialog.mode === 'add'
                ? BOT_TRIGGERS_COPY.dialog.add(
                    botTriggerKindName(dialog.source),
                  )
                : BOT_TRIGGERS_COPY.dialog.edit(eventName(dialog.kind))
            }
            titleId="bot-settings-trigger-dialog-title"
            maxWidth="lg"
            dataTestId="bot-settings-trigger-dialog"
          >
            {body}
          </DialogModal>
        )}
      </Stack>
    );
  };
  if (client === null || accountId === null || accountId === '')
    return tab(desktopSignedOutLinearConnection(client, accountId));
  // Keyed by the account, so nothing read for one account shows for another.
  return (
    <DesktopMessagingAppsProvider key={accountId}>
      <DesktopLinearConnection
        client={client}
        thisDeviceId={thisDeviceId}
        render={(linear): JSX.Element =>
          state.hasTelegramSwitch === false ? (
            tab(linear)
          ) : (
            <DesktopTelegramTrigger
              client={client}
              thisDeviceId={thisDeviceId}
              answers={state.answersTelegram}
              onAnswersChange={state.setAnswersTelegram}
              render={(telegram): JSX.Element => tab(linear, telegram)}
            />
          )
        }
      />
    </DesktopMessagingAppsProvider>
  );
}

const GMAIL_UNAVAILABLE: Promise<GmailTriggerStatusReply> = Promise.resolve({
  state: 'unavailable',
});

/**
 * The Gmail tab for this computer (CAN-10507): the computer's Gmail poller
 * status, read again whenever this Bot's Gmail is set up, removed or turned
 * on or off; Check again; and Connect Gmail in Claude, which opens
 * claude.ai's connectors page through the Plugins page's own channel.
 */
function useDesktopGmailTrigger(
  bots: BotsClient | undefined,
  settings: BotGmailTriggerSettings | null | undefined,
): BotGmailTrigger {
  const host = useMemo<BotGmailStatusHost>(
    () => ({
      read: (): Promise<GmailTriggerStatusReply> =>
        bots?.gmailTriggerStatus?.() ?? GMAIL_UNAVAILABLE,
      check: (): Promise<GmailTriggerStatusReply> =>
        bots?.checkGmailTriggers?.() ?? GMAIL_UNAVAILABLE,
    }),
    [bots],
  );
  const revision =
    settings === null || settings === undefined
      ? 'none'
      : String(settings.events.new_mail);
  const { status, check } = useBotGmailStatus(host, revision);
  return {
    status,
    check,
    onConnect: (): void => {
      window.mcpServers
        .openProviderConnectorSettings({ provider: 'claude' })
        .catch(reportClientAppError);
    },
  };
}

/**
 * A Bot's Triggers tab (CAN-10653, CAN-10513 schedules included):
 * one table of what starts the Bot. Its schedules are read once, for their
 * rows; New trigger's Schedule and a schedule's Edit open the Workflows
 * editor, which closes Settings first. With trigger sources off (the
 * release flag), the table lists messages and schedules only.
 */
function BotStartTab({
  botId,
  botName,
  hasPinnedProjects,
  pinProject,
  repositories,
  slack,
  triggersOn,
  onClose,
}: {
  readonly botId: string;
  readonly botName: string;
  readonly hasPinnedProjects: boolean;
  readonly pinProject?: BotTriggersPinProject;
  readonly repositories: readonly string[];
  readonly slack: ReactNode | null;
  readonly triggersOn: boolean;
  readonly onClose: () => void;
}): JSX.Element {
  const schedules = useDesktopBotSchedules(botId, onClose);
  const mode = useDesktopBotMode(botId, useDesktopBotModesEnabled());
  const read = schedules.schedules.status;
  const notices = (
    <>
      <DesktopBotPausedNotice botId={botId} />
      {/* CAN-10162 R5: the routines this Bot's mode keeps from running on
          their own, wherever they run, and the way to its mode. */}
      <DesktopBotModeImpact
        botId={botId}
        mode={mode.view?.effective.mode ?? null}
        onReview={(): void => {
          onClose();
          requestBotModeReview({ botId });
        }}
        onOpenSchedule={(id): void => {
          onClose();
          openBotModeImpactSchedule(id);
        }}
      />
      {schedules.failure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid="bot-settings-schedules-failure"
        >
          {schedules.failure}
        </Notice>
      )}
      {read === 'off' ? (
        <Notice intent="neutral" data-testid="bot-settings-schedules-off">
          {BOT_SCHEDULES_COPY.off}
        </Notice>
      ) : null}
      {read === 'unreadable' ? (
        <ErrorState
          space="panel"
          message={BOT_SCHEDULES_COPY.loadFailed}
          onRetry={schedules.retry}
          testId="bot-settings-schedules-load-error"
          retryTestId="bot-settings-schedules-retry"
        />
      ) : null}
    </>
  );
  if (triggersOn)
    return (
      <Stack gap="item">
        {notices}
        <BotTriggersTab
          botId={botId}
          botName={botName}
          hasPinnedProjects={hasPinnedProjects}
          {...(pinProject === undefined ? {} : { pinProject })}
          repositories={repositories}
          slack={slack}
          schedules={schedules}
        />
      </Stack>
    );
  const rows = botTriggerRows({
    schedules: read === 'ok' ? schedules.schedules.rows : null,
    timeZone: schedules.timeZone,
    now: schedules.now,
    scheduleActions: schedules.actions,
    pendingScheduleIds: schedules.pendingIds,
    triggers: null,
    repositories,
    answersTelegram: false,
  });
  return (
    <Stack gap="section">
      <Stack gap="item">
        {notices}
        <BotTriggersTable
          rows={rows}
          newKinds={['schedule']}
          onNew={(): void => schedules.actions.create()}
          testIdPrefix="bot-settings"
        />
      </Stack>
      {slack}
    </Stack>
  );
}

/**
 * The Triggers tab for `bot`, with the pin and project names its GitHub
 * events need: Turn on's inline project picker pins through the same edit
 * General's Save sends (CAN-10616 P7), and the pinned projects' names show
 * whichever context the sidebar shows. Mount it keyed by the Bot.
 */
export function DesktopBotStartTab({
  bot,
  bots,
  pinScope = null,
  slack,
  onClose,
}: {
  readonly bot: BotRecord;
  readonly bots: BotsClient | undefined;
  /**
   * The Bot's decided scope (`BotScopeView.scope`): the picker offers only
   * its projects (CAN-10683 rule D); `null` offers the selected context's.
   */
  readonly pinScope?: WorkspaceContext | null;
  /** The Bot's Slack settings, under the table (CAN-10305). */
  readonly slack: ReactNode | null;
  /** Closes the settings, before the Workflows editor or a mode review opens. */
  readonly onClose: () => void;
}): JSX.Element {
  // The Bot window and the docked Bot page never load the sidebar list.
  const { all: allProjects, offeredItems } = useBotPinProjects(pinScope);
  const triggersEnabled = useDesktopBotTriggersEnabled();
  const pin = useBotPinProject(bots, bot);
  // CAN-10616 P7: Home's project picker, over what General offers.
  const pinProject = useMemo(
    (): BotTriggersPinProject | undefined =>
      pin === null || offeredItems.length === 0
        ? undefined
        : {
            pin,
            renderPicker: (picked, onPick): JSX.Element => (
              <WorkspaceDropdown
                workspaces={[...offeredItems]}
                selectedWorkspaceId={picked}
                allowUnset
                placeholder={BOT_TRIGGERS_COPY.pickProject}
                onSelect={onPick}
                testIdPrefix="bot-settings-triggers-project"
              />
            ),
          },
    [offeredItems, pin],
  );
  // The Bot's saved pins, whichever context the sidebar shows. Their names
  // only when every pin has one, so a partial list never reads as complete.
  const repositories = useMemo(() => {
    const names = bot.pins.flatMap((pin) => {
      const name = allProjects.find(
        (project) => project.id === pin.projectId,
      )?.name;
      return name === undefined ? [] : [name];
    });
    return names.length === bot.pins.length ? names : [];
  }, [bot, allProjects]);
  return (
    <BotStartTab
      botId={bot.botId}
      botName={bot.name}
      hasPinnedProjects={bot.pins.length > 0}
      {...(pinProject === undefined ? {} : { pinProject })}
      repositories={repositories}
      slack={slack}
      triggersOn={triggersEnabled}
      onClose={onClose}
    />
  );
}
