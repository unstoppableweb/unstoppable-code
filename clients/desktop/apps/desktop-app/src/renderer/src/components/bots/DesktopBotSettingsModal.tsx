/**
 * Host adapter for a custom Bot's settings (CAN-7405, BOTS-26): the shared
 * `BotSettingsDialog` over this window's Bot registry snapshot, main's
 * person-only Bot settings route and the desktop plugin picker. Plugins save
 * as soon as they change, as the Orchestrator's do; the rest saves with Save.
 */
import type { OrchestratorSettingsTab } from '@canopy/ui-app/orchestrator/OrchestratorSettingsModal';
import { requestBotModeReview } from '@/lib/bots/bot-mode-review';
import { openBotModeImpactSchedule } from '@/lib/bots/bot-mode-schedule-impact';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import { DesktopBotModeImpact } from './DesktopBotModeReviewHost';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  BotsWriteRefusedError,
  type BotsClient,
  type BotsWriteFailureReason,
} from '@canopy/app-core';
import type { BotGmailTriggerSettings } from '@canopy/protocol/bots/bot-triggers';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  useBotSettingsDialog,
  useSharedBotsSnapshot,
  type BotSettingsDialogControls,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BOT_TRIGGERS_COPY,
  BotPluginsSaveFailure,
  BotSettingsDialog,
  BotResumeAfterUsageLimitsSetting,
  BotSchedulesPanel,
  BotTriggersPanel,
  BotWorkAtOnceSetting,
  linearConnectionPort,
  SIGNED_OUT_LINEAR_CONNECTION,
  useBotGmailStatus,
  useBotTelegramTrigger,
  useLinearTriggerConnection,
  type BotDeleteStopSharing,
  type BotGmailStatusHost,
  type BotGmailTrigger,
  type BotTelegramTrigger,
  type BotTriggersPinProject,
  type BotWorkAtOnceValue,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import { useMessagingThisComputer } from '@canopy/ui-app/settings/messaging';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { BotSettingsFocusRequest } from '@/components/app-advisor/AppAdvisorWindowSettings';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  type PluginPickerSelectionCopy,
} from '@canopy/ui-shared/lib';
import { SettingsPluginPicker } from '@/components/settings/SettingsPluginPicker';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';
import { useBotPinProject } from '@/components/bots/useBotPinProject';
import { WorkspaceDropdown } from '@/components/shared/WorkspaceDropdown';
import {
  readShareRecord,
  useBotShareRead,
} from '@/components/bots/useBotShareRead';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';
import {
  generateDesktopBotAvatar,
  saveDesktopBotPluginSelections,
  saveDesktopBotResumeAfterUsageLimits,
  saveDesktopBotWorkAtOnce,
} from '@/lib/bots/desktop-bots-client';
import {
  useDesktopBotTriggers,
  useDesktopBotTriggersEnabled,
} from '@/lib/bots/desktop-bot-triggers';
import { useDesktopBotSchedules } from '@/lib/bots/desktop-bot-schedules';
import { useDesktopBotWebhook } from '@/lib/bots/desktop-bot-webhook';
import { useDesktopBotComputerSetup } from '@/lib/bots/desktop-bot-computer-setup';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import { useRemoteControlSubscription } from '@/hooks/useRemoteControlSubscription';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import { DesktopMessagingAppsProvider } from '@/components/settings/hosted/DesktopMessagingAppsSettings';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

export interface DesktopBotSettingsModalProps {
  readonly botId: string;
  readonly onClose: () => void;
  /** After the Bot was deleted. */
  readonly onDeleted?: (bot: BotRecord) => void;
  /**
   * The control to scroll to and focus once it shows, again for each new
   * request (CAN-10290).
   */
  readonly focus?: BotSettingsFocusRequest;
  /** The tab the settings open on; the first tab when absent. */
  readonly initialTab?: OrchestratorSettingsTab;
}

const BOT_PLUGINS_LABEL = 'Plugins';

/** The Orchestrator's picker words, titled for any Bot. */
const BOT_PLUGINS_SELECTION_COPY: PluginPickerSelectionCopy = {
  ...ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  title: BOT_PLUGINS_LABEL,
};

const NO_PLUGINS: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

/** The Bot's plugin selections, read from and saved to its settings. */
function BotPluginsPicker({ botId }: { readonly botId: string }): JSX.Element {
  const [selections, setSelections] = useState<ChatTabPluginSelections | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  // Why the last save failed; the picker keeps the earlier selection.
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setSelections(settings.pluginSelections);
      })
      .catch((error: unknown) => reportClientAppError(error));
    return (): void => {
      cancelled = true;
    };
  }, [botId]);
  return (
    <>
      <SettingsPluginPicker
        label={BOT_PLUGINS_LABEL}
        selectionCopy={BOT_PLUGINS_SELECTION_COPY}
        description="Loaded when this Bot starts a new chat."
        selections={selections ?? NO_PLUGINS}
        disabled={selections === null || saving}
        onChange={(next): void => {
          setSaving(true);
          setFailure(null);
          void saveDesktopBotPluginSelections(botId, next)
            .then((saved) => setSelections(saved))
            .catch((error: unknown) => {
              reportClientAppError(error);
              setFailure(
                error instanceof BotsWriteRefusedError
                  ? error.reason
                  : 'storage_failed',
              );
            })
            .finally(() => setSaving(false));
        }}
      />
      <BotPluginsSaveFailure reason={failure} />
    </>
  );
}

/**
 * CAN-10100: the Bot's Work at once, read from and saved to its settings
 * right away. The field stays disabled while a save runs and, after a failed
 * save, until the stored value is read again: an unknown outcome shows what
 * main actually holds, and no read can land over a later save.
 */
function BotWorkAtOncePicker({
  botId,
  focusRequest,
}: {
  readonly botId: string;
  readonly focusRequest: number | undefined;
}): JSX.Element {
  const [value, setValue] = useState<BotWorkAtOnceValue | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setValue(settings.workAtOnce);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, loadAttempt]);
  return (
    <BotWorkAtOnceSetting
      {...(focusRequest === undefined ? {} : { focusRequest })}
      value={value}
      saving={saving}
      failure={failure}
      loadFailed={loadFailed}
      onRetry={(): void => setLoadAttempt((attempt) => attempt + 1)}
      onChange={(next): void => {
        setSaving(true);
        setFailure(null);
        void saveDesktopBotWorkAtOnce(botId, next)
          .then((saved) => setValue(saved))
          .catch((error: unknown) => {
            reportClientAppError(error);
            setFailure(
              error instanceof BotsWriteRefusedError
                ? error.reason
                : 'storage_failed',
            );
            setValue(null);
            setLoadAttempt((attempt) => attempt + 1);
          })
          .finally(() => setSaving(false));
      }}
    />
  );
}

/**
 * CAN-10174: the Bot's Resume after usage limits, read from and saved to its
 * settings right away, as Work at once is. After a failed save it reads the
 * stored value again, so an unknown outcome shows what main holds.
 */
function BotResumeAfterUsageLimitsPicker({
  botId,
}: {
  readonly botId: string;
}): JSX.Element {
  const [value, setValue] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setValue(settings.resumeAfterUsageLimits);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, loadAttempt]);
  return (
    <BotResumeAfterUsageLimitsSetting
      value={value}
      saving={saving}
      failure={failure}
      loadFailed={loadFailed}
      onRetry={(): void => setLoadAttempt((attempt) => attempt + 1)}
      onChange={(next): void => {
        setSaving(true);
        setFailure(null);
        void saveDesktopBotResumeAfterUsageLimits(botId, next)
          .then((saved) => setValue(saved))
          .catch((error: unknown) => {
            reportClientAppError(error);
            setFailure(
              error instanceof BotsWriteRefusedError
                ? error.reason
                : 'storage_failed',
            );
            setValue(null);
            setLoadAttempt((attempt) => attempt + 1);
          })
          .finally(() => setSaving(false));
      }}
    />
  );
}

/**
 * CAN-10216: a custom Bot's Triggers tab, read from and saved to its
 * settings at once. GitHub events come from the pinned projects; a source
 * not set up shows what the Bot's template suggests (CAN-10493). Mounted
 * keyed by the Bot, so nothing carries over to another Bot.
 */
function BotTriggersTab({
  botId,
  botName,
  hasPinnedProjects,
  repositories,
  slack,
  pinProject,
}: {
  readonly botId: string;
  readonly botName: string;
  readonly hasPinnedProjects: boolean;
  /** Turn on's inline project picker for a tab that needs a pin. */
  readonly pinProject?: BotTriggersPinProject;
  readonly repositories: readonly string[];
  /** The Bot's Slack settings, Triggers' first tab (CAN-10305). */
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
  // This computer's relay device id, which names it among the person's
  // computers: undefined until main's remote access state has loaded (the
  // tab waits), null when it has none (Remote Control never used here).
  useRemoteControlSubscription();
  const deviceId = useRemoteControlStore(
    (store) => store.state.thisDevice?.deviceId ?? null,
  );
  const hydrated = useRemoteControlStore((store) => store.hydrated);
  const thisDeviceId =
    hydrated || getRemoteControlApi() === null ? deviceId : undefined;
  const panel = (
    linear: LinearTriggerConnection,
    telegram?: BotTelegramTrigger,
  ): JSX.Element => (
    <BotTriggersPanel
      botId={botId}
      botName={botName}
      triggers={state.triggers}
      loadFailed={state.loadFailed}
      failure={state.failure}
      onRetry={state.retry}
      onChange={state.change}
      hasPinnedProjects={hasPinnedProjects}
      {...(pinProject === undefined ? {} : { pinProject })}
      repositories={repositories}
      linear={linear}
      webhook={webhook}
      thisComputer={thisComputer}
      slack={slack}
      {...(telegram === undefined ? {} : { telegram })}
      gmail={gmail}
      createdFromTemplate={state.createdFromTemplate}
      testIdPrefix="bot-settings"
    />
  );
  if (client === null || accountId === null || accountId === '')
    return panel(SIGNED_OUT_LINEAR_CONNECTION);
  // Keyed by the account, so nothing read for one account shows for another.
  return (
    <DesktopMessagingAppsProvider key={accountId}>
      <DesktopLinearConnection
        client={client}
        thisDeviceId={thisDeviceId}
        render={(linear): JSX.Element => (
          <DesktopTelegramTrigger
            client={client}
            thisDeviceId={thisDeviceId}
            answers={state.answersTelegram}
            onAnswersChange={state.setAnswersTelegram}
            render={(telegram): JSX.Element => panel(linear, telegram)}
          />
        )}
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
 * Settings → Connections, where Telegram is connected, moved and paused. Bot
 * settings show in the Bot page's own window, which has no Settings, so it
 * opens on the web, signed in.
 */
const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

function openConnectionsOnWeb(): void {
  openAuthenticatedCloudPage(CONNECTIONS_PATH);
}

/**
 * The Telegram tab for this computer (CAN-10499): the person's Telegram link
 * as Connections reads it, compared with this computer's relay device, and
 * whether this computer listens for Telegram, which Turn on changes.
 */
function DesktopTelegramTrigger({
  client,
  thisDeviceId,
  answers,
  onAnswersChange,
  render,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly thisDeviceId: string | null | undefined;
  readonly answers: boolean | null;
  readonly onAnswersChange: (answers: boolean) => void;
  readonly render: (telegram: BotTelegramTrigger) => JSX.Element;
}): JSX.Element {
  const here = useMessagingThisComputer();
  const { setListening } = here;
  const telegram = useBotTelegramTrigger({
    readLinks: () => client.read('account.telegram.link.read', {}),
    deviceId: thisDeviceId,
    here: 'this_computer',
    listening: here.listening('telegram'),
    answers,
    onAnswersChange,
    onOpenConnections: openConnectionsOnWeb,
    // Connect Telegram and Send Telegram here run the Connections row's
    // own writes in the tab (CAN-10612).
    startLink: (remoteId) =>
      client.write('account.telegram.link.start', { remoteId }),
    moveLink: (linkId, remoteId) =>
      client.write('account.telegram.link.move', { linkId, remoteId }),
    openUrl: openTelegramInBrowser,
    ...(setListening === undefined
      ? {}
      : {
          setListening: (listening: boolean): Promise<void> =>
            setListening('telegram', listening),
        }),
  });
  return render(telegram);
}

/** Telegram's one-time deep link opens in the person's browser. */
function openTelegramInBrowser(url: string): void {
  void window.api.browser.openExternal({ url });
}

/** Linear sign-in opens in the person's browser. */
function openLinearInBrowser(url: string): void {
  void window.api.browser.openExternal({ url });
}

function DesktopLinearConnection({
  client,
  thisDeviceId,
  render,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly thisDeviceId: string | null | undefined;
  readonly render: (linear: LinearTriggerConnection) => JSX.Element;
}): JSX.Element {
  const port = useMemo(() => linearConnectionPort(client), [client]);
  const linear = useLinearTriggerConnection({
    client: port,
    thisDeviceId,
    openExternal: openLinearInBrowser,
  });
  return render(linear);
}

/**
 * CAN-9594: main stops a shared Bot's share itself before it deletes the
 * Bot, and refuses when it can't; this only says so. The confirm waits while
 * the share record is read, and a failed read says Delete also stops any
 * sharing. A refusal shows main's sentence in the share dialog's words (an
 * unreachable cloud reads as "Could not reach … Cloud", not "fetch failed").
 * After `share_unconfirmed`, Delete anyway forgets the share here first,
 * which only the person may choose: the one the record held when they
 * pressed Delete. Main forgets nothing when it holds another share by then
 * (rule N), and stops whatever share it still holds before deleting.
 */
function useDeleteSharing(dialog: BotSettingsDialogControls): {
  dialog: BotSettingsDialogControls;
  stopSharing: BotDeleteStopSharing;
} {
  const confirmingBotId =
    dialog.deletePhase === 'confirming' ? (dialog.bot?.botId ?? null) : null;
  const { reading, offer } = useBotShareRead(confirmingBotId);
  const { cancelDelete, requestDelete, confirmDelete: deleteNow } = dialog;
  const failure = dialog.deleteFailure;
  // Before main's delete starts: the record read, or Forget.
  const [preparing, setPreparing] = useState(false);
  const inFlight = useRef(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  // The share named at the last Delete; null for none, or an unreadable one.
  const named = useRef<string | null>(null);
  const forgetOffered =
    forgetError === null && failure?.reason === 'share_unconfirmed';
  // The Bot confirming now; null once this unmounts. Checked after every
  // await, so nothing is deleted for a confirm no longer on screen.
  const confirming = useRef<string | null>(null);
  useEffect(() => {
    confirming.current = confirmingBotId;
    return (): void => {
      confirming.current = null;
    };
  }, [confirmingBotId]);
  const confirmDelete = useCallback((): void => {
    if (confirmingBotId === null || reading || inFlight.current) return;
    inFlight.current = true;
    setPreparing(true);
    setForgetError(null);
    const prepare = async (): Promise<string | null> => {
      if (!forgetOffered) {
        named.current = await readShareRecord(confirmingBotId).catch(
          (error: unknown) => {
            reportClientAppError(error);
            return null;
          },
        );
        return null;
      }
      const reply = await window.api.bots.shareStop({
        botId: confirmingBotId,
        expectedSharedBotId: named.current,
        forget: true,
        forDelete: true,
      });
      return reply.ok ? null : resolveSharedResourceErrorMessage(reply.message);
    };
    void prepare()
      .catch((error: unknown) => {
        reportClientAppError(error);
        return resolveSharedResourceErrorMessage(error);
      })
      .then((error) => {
        inFlight.current = false;
        setPreparing(false);
        if (confirming.current !== confirmingBotId) return;
        if (error === null) deleteNow();
        else setForgetError(error);
      });
  }, [confirmingBotId, deleteNow, forgetOffered, reading]);
  const wrapped = useMemo(
    (): BotSettingsDialogControls => ({
      ...dialog,
      // A new attempt shows no earlier refusal.
      deleteFailure: preparing ? null : dialog.deleteFailure,
      confirmDelete,
      requestDelete: (): void => {
        setForgetError(null);
        requestDelete();
      },
      cancelDelete: (): void => {
        if (preparing) return;
        setForgetError(null);
        cancelDelete();
      },
    }),
    [cancelDelete, confirmDelete, dialog, preparing, requestDelete],
  );
  const refusedForShare =
    failure?.reason === 'share_unconfirmed' ||
    failure?.reason === 'sharing_not_stopped';
  return {
    dialog: wrapped,
    stopSharing: {
      reading,
      offer,
      stopping: preparing,
      error:
        forgetError ??
        (!preparing && refusedForShare && failure.message !== null
          ? resolveSharedResourceErrorMessage(failure.message)
          : null),
      forgetOffered,
    },
  };
}

/**
 * CAN-10513: a custom Bot's Schedules tab, from the automations store. Edit
 * and New close Settings and open the Workflows editor.
 */
function BotSchedulesTab({
  botId,
  onClose,
}: {
  readonly botId: string;
  readonly onClose: () => void;
}): JSX.Element {
  const state = useDesktopBotSchedules(botId, onClose);
  const mode = useDesktopBotMode(botId, useDesktopBotModesEnabled());
  return (
    <div className="flex flex-col gap-3">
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
      <BotSchedulesPanel
        mode="edit"
        schedules={state.schedules}
        timeZone={state.timeZone}
        now={state.now}
        onRetry={state.retry}
        actions={state.actions}
        pendingIds={state.pendingIds}
        failure={state.failure}
        testIdPrefix="bot-settings"
      />
    </div>
  );
}

export function DesktopBotSettingsModal({
  botId,
  onClose,
  onDeleted,
  focus,
  initialTab,
}: DesktopBotSettingsModalProps): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const snapshot = useSharedBotsSnapshot();
  const { dialog, stopSharing } = useDeleteSharing(
    useBotSettingsDialog(bots, snapshot, botId, { onDeleted }),
  );
  const settingsClient = useMemo(
    () => bots?.botSettings?.(botId),
    [bots, botId],
  );
  // The Bot window and the docked Bot page never load the sidebar list.
  const {
    offered: projects,
    all: allProjects,
    offeredItems,
  } = useBotPinProjects();
  const close = useCallback((): void => onClose(), [onClose]);
  const triggersEnabled = useDesktopBotTriggersEnabled();
  const bot = dialog.bot;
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
    if (bot === null) return [];
    const names = bot.pins.flatMap((pin) => {
      const name = allProjects.find(
        (project) => project.id === pin.projectId,
      )?.name;
      return name === undefined ? [] : [name];
    });
    return names.length === bot.pins.length ? names : [];
  }, [bot, allProjects]);
  return (
    <BotSettingsDialog
      dialog={dialog}
      {...(initialTab === undefined ? {} : { initialTab })}
      {...(settingsClient === undefined ? {} : { settingsClient })}
      projects={projects}
      plugins={
        dialog.editable ? (
          <>
            <BotWorkAtOncePicker
              botId={botId}
              focusRequest={
                focus?.control === 'workAtOnce' ? focus.request : undefined
              }
            />
            <BotResumeAfterUsageLimitsPicker botId={botId} />
            <BotPluginsPicker botId={botId} />
          </>
        ) : null
      }
      {...(triggersEnabled && dialog.editable && bot !== null
        ? {
            triggers: (slack: ReactNode | null): JSX.Element => (
              <BotTriggersTab
                key={botId}
                botId={botId}
                botName={bot.name}
                hasPinnedProjects={bot.pins.length > 0}
                {...(pinProject === undefined ? {} : { pinProject })}
                repositories={repositories}
                slack={slack}
              />
            ),
          }
        : {})}
      {...(dialog.editable && bot !== null
        ? {
            schedules: (): JSX.Element => (
              <BotSchedulesTab key={botId} botId={botId} onClose={close} />
            ),
          }
        : {})}
      deleteStopSharing={stopSharing}
      generateAvatar={generateDesktopBotAvatar}
      onClose={close}
    />
  );
}
