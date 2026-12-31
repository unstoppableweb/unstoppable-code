'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Button,
  ErrorBanner,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { withMaskedNames } from '@canopy/ui-shared/lib/masked-names';
import type {
  SlackAccountLink,
  SlackLinkComputer,
} from '@canopy/protocol/settings/account-slack-link';
import {
  SettingsConfirmDialog,
  useSettingsBrand,
  useSettingsHost,
  useSettingsPathname,
  useSettingsPrivacy,
  useSettingsRouter,
  useSettingsSearchParams,
} from '../host';
import {
  MESSAGING_RESUME_LABEL,
  MESSAGING_THIS_COMPUTER_OPTION_LABEL,
  MESSAGING_TURN_ON_LABEL,
  MESSAGING_PAUSED_TEXT,
  messagingChannelUnavailableText,
  messagingListenSaveFailedText,
  messagingNotListeningHereText,
} from '../messaging/messaging-apps-copy';
import {
  MessagingChangeComputerDialog,
  MessagingConnectDialog,
  type MessagingComputerOption,
} from '../messaging/MessagingAppDialogs';
import { MessagingAppRow } from '../messaging/MessagingAppRow';
import {
  NO_MESSAGING_CHANNEL,
  type MessagingAppEntry,
  type MessagingChannelContribution,
} from '../messaging/MessagingAppsSection';
import {
  isSlackCallbackOutcome,
  SLACK_ADD_FIRST_LINK_LABEL,
  SLACK_ADD_TO_SLACK_LABEL,
  SLACK_ANOTHER_WORKSPACE_TEXT,
  SLACK_ANOTHER_WORKSPACE_TITLE,
  SLACK_CARD_TITLE,
  SLACK_CHANGE_COMPUTER_LABEL,
  SLACK_CONNECTED_ANNOUNCEMENT,
  SLACK_CONNECT_DIALOG_TITLE,
  SLACK_CONNECT_UNFINISHED_TITLE,
  SLACK_CONSENT_THIS_COMPUTER,
  SLACK_CONSENT_UNPICKED,
  SLACK_CONTINUE_IN_BROWSER_TEXT,
  SLACK_NOT_OFFERED_NEXT_STEP_TEXT,
  SLACK_UNAVAILABLE_TEXT,
  SLACK_UNNAMED_WORKSPACE_LABEL,
  SLACK_UNNAMED_WORKSPACE_PHRASE,
  SLACK_UNPAIRED_CHANGE_TEXT,
  SLACK_USE_THIS_COMPUTER_LABEL,
  slackActiveLinkText,
  slackAttentionText,
  slackCallbackOutcomeText,
  slackConnectRefusalText,
  slackConnectRowText,
  slackConsentText,
  slackLinkTitle,
  slackMoveRefusalText,
  slackMovedElsewhereText,
  slackNewWorkspaceText,
  slackOfflineLinkText,
  slackShortStateText,
  slackStartRefusalText,
  type SlackCallbackNoticeOutcome,
} from './slack-link-copy';
import {
  useSlackLinkHost,
  useSlackThisComputer,
  type SlackThisComputerState,
} from './slack-settings-host';
import { useSlackLinks, type SlackLinksController } from './use-slack-links';

const SLACK_INSTALL_PATH = '/slack';

export function useOpenSlackInstall(): () => void {
  const host = useSettingsHost();
  const navigation = host.useNavigation();
  return (): void =>
    navigation.openExternal(`${host.webOrigin()}${SLACK_INSTALL_PATH}`);
}

function useCallbackOutcome(): {
  readonly outcome: SlackCallbackNoticeOutcome | null;
  readonly dismiss: () => void;
  readonly linked: boolean;
  readonly changeRequested: boolean;
  readonly connectRequested: boolean;
} {
  const params = useSettingsSearchParams();
  const router = useSettingsRouter();
  const pathname = useSettingsPathname();
  const raw = params.get('slack');
  const [outcome, setOutcome] = useState<SlackCallbackNoticeOutcome | null>(
    null,
  );
  const [linked, setLinked] = useState(false);
  const [changeRequested, setChangeRequested] = useState(false);
  const [connectRequested, setConnectRequested] = useState(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  useEffect(() => {
    if (raw === null) return;
    if (isSlackCallbackOutcome(raw)) {
      if (raw === 'linked') setLinked(true);
      else setOutcome(raw);
    } else if (raw === 'change') setChangeRequested(true);
    else if (raw === 'connect') setConnectRequested(true);
    const next = new URLSearchParams(paramsRef.current.toString());
    next.delete('slack');
    next.delete('intent');
    const query = next.toString();
    router.replace(query === '' ? pathname : `${pathname}?${query}`, {
      scroll: false,
    });
  }, [raw, router, pathname]);
  const dismiss = useCallback((): void => setOutcome(null), []);
  return { outcome, dismiss, linked, changeRequested, connectRequested };
}

function OutcomeNotice({
  outcome,
  onDismiss,
}: {
  readonly outcome: SlackCallbackNoticeOutcome;
  readonly onDismiss: () => void;
}): JSX.Element {
  const brand = useSettingsBrand();
  const openSlackInstall = useOpenSlackInstall();
  const text = slackCallbackOutcomeText(outcome, brand.displayName);
  if (
    outcome === 'failed' ||
    outcome === 'expired' ||
    outcome === 'computer_not_paired' ||
    outcome === 'too_many_attempts'
  )
    return (
      <Notice
        intent="destructive"
        errorSource="slack-link-callback"
        onDismiss={onDismiss}
        data-testid="slack-link-outcome"
      >
        {text}
      </Notice>
    );
  return (
    <Notice
      intent="attention"
      onDismiss={onDismiss}
      data-testid="slack-link-outcome"
      actions={
        outcome === 'not_installed' ? (
          <NoticeButton onClick={openSlackInstall}>
            {SLACK_ADD_TO_SLACK_LABEL}
          </NoticeButton>
        ) : undefined
      }
    >
      {text}
    </Notice>
  );
}

function isQuietOutcome(
  outcome: SlackCallbackNoticeOutcome | null,
): outcome is 'cancelled' | 'unavailable' {
  return outcome === 'cancelled' || outcome === 'unavailable';
}

export function ConnectStateNotice({
  controller,
  moveInDialog,
}: {
  readonly controller: SlackLinksController;
  readonly moveInDialog: boolean;
}): JSX.Element | null {
  const brand = useSettingsBrand();
  const state = controller.connectState;
  if (moveInDialog && state.kind === 'move_refused') return null;
  switch (state.kind) {
    case 'idle':
    case 'continue_in_browser':
    case 'moved_elsewhere':
      return null;
    case 'start_refused':
      return (
        <Notice
          intent="destructive"
          errorSource="slack-link-start"
          onDismiss={controller.dismissConnectNotice}
          data-testid="slack-link-start-refused"
        >
          {slackStartRefusalText(state.reason)}
        </Notice>
      );
    case 'connect_refused':
      return (
        <Notice
          intent="destructive"
          errorSource="slack-connect-this-computer"
          title={SLACK_CONNECT_UNFINISHED_TITLE}
          onDismiss={controller.dismissConnectNotice}
          data-testid="slack-link-connect-refused"
        >
          {slackConnectRefusalText(state.reason, brand.displayName)}
        </Notice>
      );
    case 'move_refused':
      return (
        <Notice
          intent="destructive"
          errorSource="slack-link-move"
          onDismiss={controller.dismissConnectNotice}
          data-testid="slack-link-move-refused"
        >
          {slackMoveRefusalText(state.reason)}
        </Notice>
      );
  }
}

export function isThisComputer(
  computer: SlackLinkComputer,
  thisDeviceId: string | null,
): boolean {
  return (
    thisDeviceId !== null &&
    computer.deviceId !== undefined &&
    computer.deviceId === thisDeviceId
  );
}

const THIS_COMPUTER_OPTION = 'this-computer';

function workspaceLabel(link: SlackAccountLink, unnamed: string): string {
  return link.workspaceName.trim() || unnamed;
}

function computerLabel(computer: SlackLinkComputer): string {
  return computer.online ? computer.name : `${computer.name} (offline)`;
}

function changeComputerOptions(
  link: SlackAccountLink,
  computers: readonly SlackLinkComputer[],
  thisComputer: SlackThisComputerState,
  hostConnectsItself: boolean,
): readonly MessagingComputerOption[] {
  const here = isThisComputer(link.computer, thisComputer.deviceId);
  const others = computers
    .filter(
      (computer) =>
        computer.remoteId !== link.computer.remoteId &&
        !(
          hostConnectsItself && isThisComputer(computer, thisComputer.deviceId)
        ),
    )
    .sort((a, b) => Number(b.online) - Number(a.online))
    .map((computer) => ({
      value: computer.remoteId,
      label: computerLabel(computer),
      online: computer.online,
    }));
  return hostConnectsItself && !here
    ? [
        {
          value: THIS_COMPUTER_OPTION,
          label: MESSAGING_THIS_COMPUTER_OPTION_LABEL,
          online: true,
        },
        ...others,
      ]
    : others;
}

function isUnpairedLink(link: SlackAccountLink): boolean {
  return (
    link.status === 'needs_attention' &&
    link.attentionReason === 'desktop_unpaired'
  );
}

function canChangeLink(
  link: SlackAccountLink,
  options: readonly MessagingComputerOption[],
): boolean {
  return (
    options.length > 0 &&
    (link.status === 'active' ||
      link.status === 'paused' ||
      isUnpairedLink(link))
  );
}

function moveLinkFor(
  controller: SlackLinksController,
  computers: readonly SlackLinkComputer[],
  thisComputer: SlackThisComputerState,
  changeListening: (listening: boolean) => Promise<void>,
): (link: SlackAccountLink, value: string) => Promise<boolean> {
  return async (link, value) => {
    if (value !== THIS_COMPUTER_OPTION)
      return (
        (await controller.move(
          link.linkId,
          value,
          computers.find((computer) => computer.remoteId === value)?.name,
        )) !== 'refused'
      );
    const pairedHere = computers.find((computer) =>
      isThisComputer(computer, thisComputer.deviceId),
    );
    if (pairedHere === undefined) {
      controller.connect(null);
      return true;
    }
    const outcome = await controller.move(link.linkId, pairedHere.remoteId);
    if (
      outcome === 'moved' &&
      thisComputer.setListening !== undefined &&
      thisComputer.listening !== true
    )
      await changeListening(true);
    return outcome !== 'refused';
  };
}

interface LinkRowContext {
  readonly computers: readonly SlackLinkComputer[];
  readonly controller: SlackLinksController;
  readonly thisComputer: SlackThisComputerState;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly available: boolean;
  readonly onDisconnect: (link: SlackAccountLink) => void;
  readonly onChangeComputer: (link: SlackAccountLink) => void;
}

function LinkRow({
  link,
  context,
  children,
}: {
  readonly link: SlackAccountLink;
  readonly context: LinkRowContext;
  readonly children?: ReactNode;
}): JSX.Element {
  const {
    computers,
    controller,
    thisComputer,
    changeListening,
    available,
    onDisconnect,
    onChangeComputer,
  } = context;
  const brand = useSettingsBrand();
  const openSlackInstall = useOpenSlackInstall();
  const slackHost = useSlackLinkHost();
  const [turningOn, setTurningOn] = useState(false);
  const busy = controller.busyLinkId === link.linkId;
  const moving = controller.movingLinkId === link.linkId;
  const here = isThisComputer(link.computer, thisComputer.deviceId);
  const hostConnectsItself = slackHost.kind === 'thisComputer';
  const options = changeComputerOptions(
    link,
    computers,
    thisComputer,
    hostConnectsItself,
  );
  const canChange = canChangeLink(link, options);
  const { setListening } = thisComputer;
  const notListeningHere =
    here &&
    link.status === 'active' &&
    thisComputer.listening === false &&
    setListening !== undefined;
  const attention = link.status === 'needs_attention';
  const paused = link.status === 'paused';
  const offline = link.status === 'active' && !here && !link.computer.online;
  const useThisComputer = offline && hostConnectsItself;
  const unpaired = isUnpairedLink(link);
  const changeIsTheFix = canChange && (offline || unpaired) && !useThisComputer;
  const workspace = workspaceLabel(link, SLACK_UNNAMED_WORKSPACE_LABEL);

  let state: ReactNode;
  let fix: ReactNode = undefined;
  if (!available) state = messagingChannelUnavailableText('slack');
  else if (attention) {
    state =
      unpaired && canChange
        ? SLACK_UNPAIRED_CHANGE_TEXT
        : slackAttentionText(link.attentionReason, brand.displayName);
    if (link.attentionReason === 'not_installed')
      fix = (
        <Button size="compact" onClick={openSlackInstall}>
          {SLACK_ADD_TO_SLACK_LABEL}
        </Button>
      );
    else if (!(unpaired && canChange))
      fix = (
        <Button
          size="compact"
          variant="secondary"
          aria-disabled={controller.connecting}
          onClick={() => {
            if (controller.connecting) return;
            controller.connect(here ? null : link.computer.remoteId);
          }}
          data-testid="slack-link-connect-again"
        >
          Connect again
        </Button>
      );
  } else if (paused) {
    state = MESSAGING_PAUSED_TEXT;
    fix = (
      <Button
        size="compact"
        variant="secondary"
        aria-disabled={busy}
        aria-busy={busy}
        onClick={() => {
          if (!busy) void controller.setPaused(link.linkId, false);
        }}
        data-testid="slack-link-resume"
      >
        {MESSAGING_RESUME_LABEL}
      </Button>
    );
  } else if (notListeningHere) {
    state = messagingNotListeningHereText('slack');
    fix = (
      <Button
        size="compact"
        variant="secondary"
        aria-disabled={turningOn}
        aria-busy={turningOn}
        onClick={() => {
          if (turningOn) return;
          setTurningOn(true);
          void changeListening(true).finally(() => setTurningOn(false));
        }}
        data-testid="slack-link-turn-on"
      >
        {MESSAGING_TURN_ON_LABEL}
      </Button>
    );
  } else if (offline) {
    state = slackOfflineLinkText(
      link.computer.name,
      brand.displayName,
      canChange,
    );
    if (useThisComputer) {
      const moveLink = moveLinkFor(
        controller,
        computers,
        thisComputer,
        changeListening,
      );
      fix = (
        <Button
          size="compact"
          variant="secondary"
          aria-disabled={moving || controller.connecting}
          aria-busy={moving}
          onClick={() => {
            if (moving || controller.connecting) return;
            void moveLink(link, THIS_COMPUTER_OPTION);
          }}
          data-testid="slack-link-use-this-computer"
        >
          {SLACK_USE_THIS_COMPUTER_LABEL}
        </Button>
      );
    }
  } else state = slackActiveLinkText(here ? null : link.computer.name);

  if (attention && fix !== undefined && available)
    state = slackShortStateText(
      { kind: 'attention', reason: link.attentionReason },
      brand.displayName,
    );
  if (offline && (useThisComputer || changeIsTheFix))
    state = slackShortStateText(
      { kind: 'offline', computerName: link.computer.name },
      brand.displayName,
    );
  if (available && changeIsTheFix)
    fix = (
      <Button
        size="compact"
        variant="secondary"
        onClick={() => onChangeComputer(link)}
        data-testid="slack-link-change-fix"
      >
        {SLACK_CHANGE_COMPUTER_LABEL}
      </Button>
    );

  return (
    <MessagingAppRow
      channel="slack"
      title={slackLinkTitle(workspace)}
      privateTitle
      state={state}
      attention={attention && available}
      working={
        available && link.status === 'active' && !notListeningHere && !offline
      }
      fix={fix}
      status={link.status}
      testIdPrefix="slack-link"
      menuName={workspace}
      menuFallbackName="this workspace"
      menu={{
        paused: link.status === 'active' ? false : undefined,
        onPause: (): void => {
          if (!busy && !moving) void controller.setPaused(link.linkId, true);
        },
        onChangeComputer:
          canChange && !changeIsTheFix
            ? (): void => onChangeComputer(link)
            : undefined,
        onDisconnect: (): void => {
          if (!busy && !moving) onDisconnect(link);
        },
      }}
    >
      {children}
    </MessagingAppRow>
  );
}

function defaultWebComputer(
  links: readonly SlackAccountLink[],
  computers: readonly SlackLinkComputer[],
): string | null {
  const linked = links
    .map((link) =>
      computers.find(
        (computer) => computer.remoteId === link.computer.remoteId,
      ),
    )
    .find((computer) => computer !== undefined);
  if (linked?.online === true) return linked.remoteId;
  const online = computers.filter((computer) => computer.online);
  if (online.length === 1) return online[0]?.remoteId ?? null;
  if (linked !== undefined) return linked.remoteId;
  return computers.length === 1 ? (computers[0]?.remoteId ?? null) : null;
}

function usePickedComputer(
  controller: SlackLinksController,
  links: readonly SlackAccountLink[],
  computers: readonly SlackLinkComputer[],
): {
  readonly options: readonly MessagingComputerOption[];
  readonly value: string | null;
  readonly pick: (value: string) => void;
  readonly target: { remoteId: string | null; name: string | null } | undefined;
} {
  const host = useSlackLinkHost();
  const thisComputer = useSlackThisComputer();
  const [picked, setPicked] = useState<string | null>(null);
  if (host.kind !== 'thisComputer') {
    const preferred =
      picked ??
      controller.preselectedRemoteId ??
      defaultWebComputer(links, computers);
    const selected =
      computers.find((computer) => computer.remoteId === preferred) ?? null;
    return {
      options:
        host.kind === 'inline' && computers.length > 1
          ? computers.map((computer) => ({
              value: computer.remoteId,
              label: computerLabel(computer),
              online: computer.online,
            }))
          : [],
      value: selected?.remoteId ?? null,
      pick: setPicked,
      target:
        host.kind !== 'inline'
          ? { remoteId: null, name: null }
          : selected === null
            ? undefined
            : { remoteId: selected.remoteId, name: selected.name },
    };
  }
  const others = computers.filter(
    (computer) => !isThisComputer(computer, thisComputer.deviceId),
  );
  const selected =
    others.find((computer) => computer.remoteId === picked) ?? null;
  return {
    options:
      others.length === 0
        ? []
        : [
            {
              value: THIS_COMPUTER_OPTION,
              label: MESSAGING_THIS_COMPUTER_OPTION_LABEL,
              online: true,
            },
            ...others.map((computer) => ({
              value: computer.remoteId,
              label: computerLabel(computer),
              online: computer.online,
            })),
          ],
    value: selected?.remoteId ?? THIS_COMPUTER_OPTION,
    pick: setPicked,
    target:
      selected === null
        ? { remoteId: null, name: null }
        : { remoteId: selected.remoteId, name: selected.name },
  };
}

export function ConnectDialog({
  controller,
  links,
  computers,
  computer,
  onClose,
}: {
  readonly controller: SlackLinksController;
  readonly links: readonly SlackAccountLink[];
  readonly computers: readonly SlackLinkComputer[];
  readonly computer?: {
    readonly remoteId: string | null;
    readonly name: string | null;
  };
  readonly onClose: () => void;
}): JSX.Element {
  const brand = useSettingsBrand();
  const privacy = useSettingsPrivacy();
  const openSlackInstall = useOpenSlackInstall();
  const picker = usePickedComputer(controller, links, computers);
  const target = computer ?? picker.target;
  return (
    <MessagingConnectDialog
      title={SLACK_CONNECT_DIALOG_TITLE}
      testIdPrefix="slack-link"
      message={
        <span data-testid="slack-link-consent">
          {withMaskedNames(
            slackConsentText(
              target === undefined
                ? SLACK_CONSENT_UNPICKED
                : (target.name ?? SLACK_CONSENT_THIS_COMPUTER),
            ),
            [target?.name ?? null],
            privacy.maskClassName,
          )}
        </span>
      }
      computers={
        computer === undefined && picker.options.length > 0
          ? {
              options: picker.options,
              value: picker.value,
              onChange: picker.pick,
            }
          : undefined
      }
      footnote={
        <span data-testid="slack-link-add-first">
          {slackNewWorkspaceText(brand.displayName)}{' '}
          <Button
            onClick={openSlackInstall}
            variant="link"
            data-settings-control="link"
          >
            {SLACK_ADD_FIRST_LINK_LABEL}
          </Button>
        </span>
      }
      confirmLabel="Connect"
      confirmDisabled={target === undefined}
      busy={controller.connecting}
      busyLabel="Connecting…"
      onConfirm={() => {
        if (controller.connecting || target === undefined) return;
        controller.connect(target.remoteId);
        onClose();
      }}
      onCancel={onClose}
    />
  );
}

function DisconnectDialog({
  link,
  controller,
  onClose,
  changeListening,
}: {
  readonly link: SlackAccountLink;
  readonly controller: SlackLinksController;
  readonly onClose: () => void;
  readonly changeListening: (listening: boolean) => Promise<void>;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const thisComputer = useSlackThisComputer();
  const busy = controller.busyLinkId === link.linkId;
  const blockClass = privacy.blockClassName || undefined;
  return (
    <SettingsConfirmDialog
      title="Disconnect Slack?"
      message={
        <>
          Your mentions in{' '}
          <span className={blockClass}>
            {workspaceLabel(link, SLACK_UNNAMED_WORKSPACE_PHRASE)}
          </span>{' '}
          stop reaching <span className={blockClass}>{link.computer.name}</span>
          . You can connect again any time.
        </>
      }
      confirmLabel="Disconnect"
      busyLabel="Disconnecting…"
      busy={busy}
      destructive
      onConfirm={() => {
        void controller.remove(link.linkId).then((removed) => {
          if (!removed) return;
          onClose();
          const anotherLinkHere = (controller.data?.links ?? []).some(
            (other) =>
              other.linkId !== link.linkId &&
              isThisComputer(other.computer, thisComputer.deviceId),
          );
          if (
            thisComputer.setListening !== undefined &&
            thisComputer.listening === true &&
            isThisComputer(link.computer, thisComputer.deviceId) &&
            !anotherLinkHere
          )
            void changeListening(false);
        });
      }}
      onCancel={() => {
        controller.clearActionError();
        onClose();
      }}
      dataTestId="slack-link-disconnect-dialog"
      errorMessage={controller.actionError?.copy}
      errorSource="slack-link-remove"
      errorDetails={controller.actionError?.details}
    />
  );
}

const NEW_TASK_PATH = '/chat';

export function SlackSectionAbsent(): JSX.Element | null {
  const params = useSettingsSearchParams();
  const router = useSettingsRouter();
  const [fromSlackLink] = useState(() => params.get('slack') !== null);
  if (!fromSlackLink) return null;
  return (
    <Notice
      intent="neutral"
      title={SLACK_UNAVAILABLE_TEXT}
      actions={
        <NoticeButton
          onClick={() => router.push(NEW_TASK_PATH)}
          data-testid="slack-link-not-offered-start-task"
        >
          Start a task
        </NoticeButton>
      }
      data-testid="slack-link-not-offered"
    >
      {SLACK_NOT_OFFERED_NEXT_STEP_TEXT}
    </Notice>
  );
}

export interface SlackMessagingAppProps {
  readonly userId: string;
  readonly offered: boolean;
  readonly children: (slack: MessagingChannelContribution) => ReactNode;
}

export function SlackMessagingApp({
  userId,
  offered,
  children,
}: SlackMessagingAppProps): JSX.Element {
  if (!offered) return <>{children(NO_MESSAGING_CHANNEL)}</>;
  return (
    <OfferedSlackMessagingApp userId={userId}>
      {children}
    </OfferedSlackMessagingApp>
  );
}

function OfferedSlackMessagingApp({
  userId,
  children,
}: {
  readonly userId: string;
  readonly children: (slack: MessagingChannelContribution) => ReactNode;
}): JSX.Element {
  const controller = useSlackLinks({ userId });
  const { outcome, dismiss, linked, changeRequested, connectRequested } =
    useCallbackOutcome();
  const slackHost = useSlackLinkHost();
  const brand = useSettingsBrand();
  const thisComputer = useSlackThisComputer();
  const announcements = controller.connectedCount + (linked ? 1 : 0);
  const [disconnecting, setDisconnecting] = useState<SlackAccountLink | null>(
    null,
  );
  const [changingLinkId, setChangingLinkId] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [listenFailed, setListenFailed] = useState(false);
  const changeListening = (listening: boolean): Promise<void> => {
    const { setListening } = thisComputer;
    if (setListening === undefined) return Promise.resolve();
    setListenFailed(false);
    return setListening(listening).catch(() => setListenFailed(true));
  };
  const data = controller.data;
  const computers = data?.computers ?? [];
  const links = data?.links ?? [];
  const hostConnectsItself = slackHost.kind === 'thisComputer';

  const connectOpenedForRequest = useRef(false);
  useEffect(() => {
    if (!connectRequested) {
      connectOpenedForRequest.current = false;
      return;
    }
    if (connectOpenedForRequest.current) return;
    connectOpenedForRequest.current = true;
    setConnectOpen(true);
  }, [connectRequested]);

  const changeable = links.filter((link) =>
    canChangeLink(
      link,
      changeComputerOptions(link, computers, thisComputer, hostConnectsItself),
    ),
  );
  const requestedLinkId = changeRequested
    ? (
        changeable.find(
          (link) => link.status === 'active' && !link.computer.online,
        ) ?? changeable[0]
      )?.linkId
    : undefined;
  const changeRequestHandled = useRef(false);
  useEffect(() => {
    if (changeRequestHandled.current || requestedLinkId === undefined) return;
    changeRequestHandled.current = true;
    setChangingLinkId(requestedLinkId);
  }, [requestedLinkId]);

  const cardActionError =
    disconnecting === null ? controller.actionError : null;
  const { connectState } = controller;
  const connectKind = connectState.kind;
  const quietOutcome = isQuietOutcome(outcome) ? outcome : null;
  useEffect(() => {
    if (connectKind !== 'idle' && quietOutcome !== null) dismiss();
  }, [connectKind, quietOutcome, dismiss]);
  const status =
    connectKind === 'continue_in_browser' ? (
      <span role="status" data-testid="slack-link-continue-in-browser">
        {SLACK_CONTINUE_IN_BROWSER_TEXT}
      </span>
    ) : connectState.kind === 'moved_elsewhere' ? (
      <span role="status" data-testid="slack-link-moved-elsewhere">
        {slackMovedElsewhereText(connectState.computerName, brand.displayName)}
      </span>
    ) : quietOutcome !== null ? (
      <span role="status" data-testid="slack-link-outcome">
        {slackCallbackOutcomeText(quietOutcome, brand.displayName)}
      </span>
    ) : null;
  const noticeOutcome = quietOutcome === null ? outcome : null;
  const hasNotice =
    noticeOutcome !== null ||
    connectKind === 'start_refused' ||
    connectKind === 'connect_refused' ||
    (connectKind === 'move_refused' && changingLinkId === null) ||
    cardActionError !== null ||
    listenFailed;
  const notices = hasNotice ? (
    <>
      {noticeOutcome === null ? null : (
        <OutcomeNotice outcome={noticeOutcome} onDismiss={dismiss} />
      )}
      <ConnectStateNotice
        controller={controller}
        moveInDialog={changingLinkId !== null}
      />
      {cardActionError === null ? null : (
        <ErrorBanner
          errorSource="slack-link-action"
          className=""
          error={cardActionError.copy}
          details={cardActionError.details}
        />
      )}
      {listenFailed ? (
        <ErrorBanner
          errorSource="slack-link-listen"
          className=""
          error={messagingListenSaveFailedText('slack')}
        />
      ) : null}
    </>
  ) : null;

  const announcement = (
    <p role="status" className="sr-only" data-testid="slack-link-announcement">
      {announcements === 0 ? null : (
        <span key={announcements}>{SLACK_CONNECTED_ANNOUNCEMENT}</span>
      )}
    </p>
  );
  const changingLink =
    changeable.find((link) => link.linkId === changingLinkId) ?? null;
  const overlays = (
    <>
      {announcement}
      {connectOpen && data !== null ? (
        <ConnectDialog
          controller={controller}
          links={links}
          computers={computers}
          onClose={() => setConnectOpen(false)}
        />
      ) : null}
      {changingLink === null ? null : (
        <ChangeComputerDialog
          link={changingLink}
          computers={computers}
          controller={controller}
          thisComputer={thisComputer}
          changeListening={changeListening}
          onClose={() => setChangingLinkId(null)}
        />
      )}
      {disconnecting === null ? null : (
        <DisconnectDialog
          link={disconnecting}
          controller={controller}
          onClose={() => setDisconnecting(null)}
          changeListening={changeListening}
        />
      )}
    </>
  );

  if (data === null) {
    if (controller.loadError === null)
      return <>{children({ entries: [], overlays, loading: true })}</>;
    return (
      <>
        {children({
          loading: false,
          overlays,
          entries: [
            {
              key: 'slack-connect',
              connected: false,
              row: (
                <MessagingAppRow
                  channel="slack"
                  title={SLACK_CARD_TITLE}
                  state={slackConnectRowText(hostConnectsItself)}
                  dot={null}
                  testIdPrefix="slack-link-ready"
                >
                  {notices}
                  <ErrorBanner
                    errorSource="slack-link-load"
                    className=""
                    error={controller.loadError.copy}
                    details={controller.loadError.details}
                    onRetry={() => controller.refresh()}
                  />
                </MessagingAppRow>
              ),
            },
          ],
        })}
      </>
    );
  }

  if (!data.available && links.length === 0)
    return <>{children({ entries: [], overlays, loading: false })}</>;

  const context: LinkRowContext = {
    computers,
    controller,
    thisComputer,
    changeListening,
    available: data.available,
    onDisconnect: setDisconnecting,
    onChangeComputer: (link) => setChangingLinkId(link.linkId),
  };
  const hasLinks = links.length > 0;
  const noComputer = slackHost.kind === 'inline' && computers.length === 0;
  const entries: MessagingAppEntry[] = links.map((link, index) => ({
    key: `slack-link-${link.linkId}`,
    connected: true,
    row: (
      <LinkRow link={link} context={context}>
        {index === 0 ? notices : null}
      </LinkRow>
    ),
  }));
  if (data.available)
    entries.push({
      key: 'slack-connect',
      connected: false,
      row: (
        <MessagingAppRow
          channel="slack"
          title={hasLinks ? SLACK_ANOTHER_WORKSPACE_TITLE : SLACK_CARD_TITLE}
          state={
            status ??
            (hasLinks
              ? SLACK_ANOTHER_WORKSPACE_TEXT
              : slackConnectRowText(hostConnectsItself))
          }
          testIdPrefix="slack-link-ready"
          fix={
            <Button
              size="compact"
              variant="secondary"
              loading={controller.connecting}
              loadingLabel="Connecting…"
              loadingSpinnerOnly
              onClick={() => {
                if (!controller.connecting) setConnectOpen(true);
              }}
              data-testid="slack-link-connect"
            >
              Connect
            </Button>
          }
        >
          {hasLinks ? null : notices}
        </MessagingAppRow>
      ),
    });
  return (
    <>
      {children({
        entries,
        overlays,
        loading: false,
        noComputer,
      })}
    </>
  );
}

function ChangeComputerDialog({
  link,
  computers,
  controller,
  thisComputer,
  changeListening,
  onClose,
}: {
  readonly link: SlackAccountLink;
  readonly computers: readonly SlackLinkComputer[];
  readonly controller: SlackLinksController;
  readonly thisComputer: SlackThisComputerState;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const slackHost = useSlackLinkHost();
  const options = changeComputerOptions(
    link,
    computers,
    thisComputer,
    slackHost.kind === 'thisComputer',
  );
  const moveLink = moveLinkFor(
    controller,
    computers,
    thisComputer,
    changeListening,
  );
  const blockClass = privacy.blockClassName || undefined;
  return (
    <MessagingChangeComputerDialog
      who={
        <>
          Mentions from{' '}
          <span className={blockClass}>
            {workspaceLabel(link, SLACK_UNNAMED_WORKSPACE_PHRASE)}
          </span>{' '}
          on Slack will start work on the computer you choose.
        </>
      }
      options={options}
      saving={controller.movingLinkId === link.linkId}
      onSave={async (value) => {
        const moved = await moveLink(link, value);
        if (moved) onClose();
        return moved;
      }}
      onCancel={() => {
        if (controller.connectState.kind === 'move_refused')
          controller.dismissConnectNotice();
        onClose();
      }}
      error={
        controller.connectState.kind === 'move_refused'
          ? slackMoveRefusalText(controller.connectState.reason)
          : null
      }
      errorSource="slack-link-move"
      testIdPrefix="slack-link"
    />
  );
}
