'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import {
  Button,
  ErrorBanner,
  type ProviderStatusDotTone,
} from '@canopy/ui-shared/components';
import type {
  SlackAccountLink,
  SlackLinkComputer,
} from '@canopy/protocol/settings/account-slack-link';
import { useSettingsBrand } from '../host';
import {
  MESSAGING_PAUSED_TEXT,
  MESSAGING_RESUME_LABEL,
  MESSAGING_TURN_ON_LABEL,
  messagingListenSaveFailedText,
  messagingNotListeningHereText,
} from '../messaging/messaging-apps-copy';
import { MessagingAppListContext } from '../messaging/messaging-app-list';
import { MessagingAppRow } from '../messaging/MessagingAppRow';
import {
  ConnectDialog,
  ConnectStateNotice,
  isThisComputer,
  useOpenSlackInstall,
} from './SlackLinkSettings';
import {
  SLACK_AGENT_CONNECTED_TEXT,
  SLACK_AGENT_LOAD_FAILED_TEXT,
  SLACK_ADD_TO_SLACK_LABEL,
  SLACK_AGENT_NOT_CONNECTED_TEXT,
  SLACK_CARD_TITLE,
  SLACK_CONTINUE_IN_BROWSER_TEXT,
  SLACK_UNAVAILABLE_TEXT,
  SLACK_UNNAMED_WORKSPACE_LABEL,
  slackAgentNotListeningText,
  slackLinkTitle,
  slackShortStateText,
} from './slack-link-copy';
import { useSlackLinkHost, useSlackThisComputer } from './slack-settings-host';
import { useSlackLinks } from './use-slack-links';

// ---------------------------------------------------------------------------
// The Slack connection row at the top of an agent's Slack tab: whether Slack
// reaches the computer the agent runs on, and the one button that connects
// it or fixes it. It runs the Connections page's own link controller and
// Connect dialog (`useSlackLinks`, `ConnectDialog`), so connecting here is
// connecting there: on desktop the one-click flow for this computer, on web
// the Connections page in the browser. Linked workspaces are managed on
// that page; this row only says which one reaches the agent.
// ---------------------------------------------------------------------------

/** The link that reaches the computer: working first, then paused. */
const STATUS_ORDER: Readonly<Record<SlackAccountLink['status'], number>> = {
  active: 0,
  paused: 1,
  needs_attention: 2,
};

function computerLink(
  links: readonly SlackAccountLink[],
  deviceId: string | null,
): SlackAccountLink | undefined {
  if (deviceId === null) return undefined;
  return links
    .filter((link) => link.computer.deviceId === deviceId)
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])[0];
}

export interface SlackAgentConnectionProps {
  /** The signed-in account's key; a change starts the row over. */
  readonly userId: string;
  /**
   * The relay device id of the computer the agent runs on; absent, the
   * computer the host runs on.
   */
  readonly computerDeviceId?: string | null;
  /** Whether that computer listens for Slack, from its terms read. */
  readonly listening: boolean;
  /** A link landed or listening changed: the tab reads its terms again. */
  readonly onChanged: () => void;
  readonly testIdPrefix: string;
}

export function SlackAgentConnection({
  userId,
  computerDeviceId,
  listening,
  onChanged,
  testIdPrefix,
}: SlackAgentConnectionProps): JSX.Element | null {
  const prefix = `${testIdPrefix}-slack-connection`;
  const controller = useSlackLinks({ userId });
  const host = useSlackLinkHost();
  const brand = useSettingsBrand();
  const thisComputer = useSlackThisComputer();
  const openSlackInstall = useOpenSlackInstall();
  const [connectOpen, setConnectOpen] = useState(false);
  const [listenFailed, setListenFailed] = useState(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const deviceId =
    computerDeviceId === undefined ? thisComputer.deviceId : computerDeviceId;
  const here =
    computerDeviceId === undefined ||
    (deviceId !== null && deviceId === thisComputer.deviceId);

  // A new link, or this computer starting or stopping to listen, changes
  // what the agent's computer shares: read its terms again.
  const { connectedCount } = controller;
  const hereListening = here ? thisComputer.listening : null;
  const seen = useRef({ connectedCount, hereListening });
  useEffect(() => {
    const before = seen.current;
    seen.current = { connectedCount, hereListening };
    if (
      before.connectedCount !== connectedCount ||
      (before.hereListening !== null && before.hereListening !== hereListening)
    )
      onChangedRef.current();
  }, [connectedCount, hereListening]);

  const data = controller.data;
  if (data === null) {
    // Still loading: nothing yet. A failed read says so, with Try again,
    // since the row may be the tab's only way to act.
    if (controller.loadError === null) return null;
    return (
      <MessagingAppRow
        channel="slack"
        title={SLACK_CARD_TITLE}
        state={SLACK_AGENT_LOAD_FAILED_TEXT}
        attention
        // The link wasn't read, so the row can't say whether it's connected.
        dot={null}
        testIdPrefix={prefix}
        status="failed"
        fix={
          <Button
            size="compact"
            variant="secondary"
            loading={controller.loading}
            loadingLabel="Trying again…"
            loadingSpinnerOnly
            onClick={(): void => controller.refresh()}
            data-testid={`${prefix}-retry`}
          >
            Try again
          </Button>
        }
      />
    );
  }
  const link = computerLink(data.links, deviceId);
  const paired: SlackLinkComputer | undefined =
    deviceId === null
      ? undefined
      : // Matches the agent's computer by relay device id, this one or not.
        data.computers.find((computer) => isThisComputer(computer, deviceId));
  // The computer Connect links: this one, which the desktop connects
  // itself, or the agent's by its remote id. Without it, a browser hand-off
  // host lets the Connections page pick.
  const target =
    host.kind === 'thisComputer' && here
      ? { remoteId: null, name: null }
      : paired === undefined
        ? undefined
        : { remoteId: paired.remoteId, name: paired.name };
  const canConnect = host.kind === 'browser' || target !== undefined;
  const startConnect = (): void => {
    if (controller.connecting) return;
    if (target === undefined) controller.connect(null);
    else setConnectOpen(true);
  };
  const connectButton = (label: string, testId: string): JSX.Element => (
    <Button
      size="compact"
      variant="secondary"
      loading={controller.connecting}
      loadingLabel="Connecting…"
      loadingSpinnerOnly
      onClick={startConnect}
      data-testid={testId}
    >
      {label}
    </Button>
  );

  let title: string = SLACK_CARD_TITLE;
  let state: string;
  let attention = false;
  let working = false;
  let fix: JSX.Element | undefined;
  const waiting = controller.connectState.kind === 'continue_in_browser';
  if (link === undefined) {
    state = waiting
      ? SLACK_CONTINUE_IN_BROWSER_TEXT
      : data.available
        ? SLACK_AGENT_NOT_CONNECTED_TEXT
        : SLACK_UNAVAILABLE_TEXT;
    if (data.available && canConnect)
      fix = connectButton('Connect', `${prefix}-connect`);
  } else {
    title = slackLinkTitle(
      link.workspaceName.trim() || SLACK_UNNAMED_WORKSPACE_LABEL,
    );
    if (link.status === 'needs_attention') {
      attention = true;
      state = slackShortStateText(
        { kind: 'attention', reason: link.attentionReason },
        brand.displayName,
      );
      // The Connections page's fix for each reason: the app missing from the
      // workspace needs Add to Slack first; moving an unpaired link stays on
      // the Connections page.
      if (link.attentionReason === 'not_installed')
        fix = (
          <Button
            size="compact"
            variant="secondary"
            onClick={openSlackInstall}
            data-testid={`${prefix}-add-to-slack`}
          >
            {SLACK_ADD_TO_SLACK_LABEL}
          </Button>
        );
      else if (canConnect)
        fix = connectButton('Connect again', `${prefix}-connect-again`);
    } else if (link.status === 'paused') {
      state = MESSAGING_PAUSED_TEXT;
      const busy = controller.busyLinkId === link.linkId;
      fix = (
        <Button
          size="compact"
          variant="secondary"
          aria-disabled={busy}
          aria-busy={busy}
          onClick={(): void => {
            if (!busy) void controller.setPaused(link.linkId, false);
          }}
          data-testid={`${prefix}-resume`}
        >
          {MESSAGING_RESUME_LABEL}
        </Button>
      );
    } else if (!listening) {
      state = here
        ? messagingNotListeningHereText('slack')
        : slackAgentNotListeningText(link.computer.name);
      const { setListening } = thisComputer;
      if (here && setListening !== undefined)
        fix = (
          <Button
            size="compact"
            variant="secondary"
            onClick={(): void => {
              setListenFailed(false);
              // The listening effect above reads the terms again.
              setListening(true).catch(() => setListenFailed(true));
            }}
            data-testid={`${prefix}-turn-on`}
          >
            {MESSAGING_TURN_ON_LABEL}
          </Button>
        );
    } else if (!here && !link.computer.online) {
      // A desktop knows it's on itself, as the Connections page says.
      state = slackShortStateText(
        { kind: 'offline', computerName: link.computer.name },
        brand.displayName,
      );
    } else {
      state = SLACK_AGENT_CONNECTED_TEXT;
      working = true;
    }
  }

  // The Connected list's dot fits a link; with none yet the row is not
  // connected, or connecting while a connect or the browser hand-off runs.
  // `null` leaves the row's own dot, which `MessagingAppRow` tells from
  // passing no `dot` at all.
  const noLinkDot: ProviderStatusDotTone | null =
    link !== undefined
      ? null
      : waiting || controller.connecting
        ? 'pending'
        : 'signed-out';

  return (
    <MessagingAppListContext.Provider value="connected">
      <MessagingAppRow
        channel="slack"
        title={title}
        privateTitle={link !== undefined}
        state={state}
        attention={attention}
        working={working}
        {...(noLinkDot === null ? {} : { dot: noLinkDot })}
        testIdPrefix={prefix}
        status={link?.status ?? 'none'}
        {...(fix === undefined ? {} : { fix })}
      >
        <ConnectStateNotice controller={controller} moveInDialog={false} />
        {controller.actionError === null ? null : (
          <ErrorBanner
            errorSource="slack-agent-connection-action"
            className=""
            error={controller.actionError.copy}
            details={controller.actionError.details}
          />
        )}
        {listenFailed ? (
          <ErrorBanner
            errorSource="slack-agent-connection-listen"
            className=""
            error={messagingListenSaveFailedText('slack')}
          />
        ) : null}
      </MessagingAppRow>
      {connectOpen && target !== undefined ? (
        <ConnectDialog
          controller={controller}
          links={data.links}
          computers={data.computers}
          computer={target}
          onClose={(): void => setConnectOpen(false)}
        />
      ) : null}
    </MessagingAppListContext.Provider>
  );
}
