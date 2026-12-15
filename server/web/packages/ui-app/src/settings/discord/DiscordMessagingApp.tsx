'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Button, ErrorBanner, Notice } from '@canopy/ui-shared/components';
import {
  DISCORD_LINK_OUTCOMES,
  type DiscordAccountLink,
  type DiscordLinkComputer,
  type DiscordLinkOutcome,
} from '@canopy/protocol/settings/account-discord-link';
import {
  SettingsConfirmDialog,
  useSettingsHost,
  useSettingsPathname,
  useSettingsPrivacy,
  useSettingsRouter,
  useSettingsSearchParams,
} from '../host';
import {
  MESSAGING_CHANGE_COMPUTER_LABEL,
  MESSAGING_PAUSED_TEXT,
  MESSAGING_RESUME_LABEL,
  MESSAGING_THIS_COMPUTER_OPTION_LABEL,
  MESSAGING_TURN_ON_LABEL,
  messagingChannelUnavailableText,
  messagingDisconnectTitle,
  messagingListenSaveFailedText,
  messagingNotListeningHereText,
  messagingStartsWorkText,
} from '../messaging/messaging-apps-copy';
import {
  MessagingChangeComputerDialog,
  MessagingConnectDialog,
  firstOnlineComputer,
  type MessagingComputerOption,
} from '../messaging/MessagingAppDialogs';
import { MessagingAppRow } from '../messaging/MessagingAppRow';
import {
  NO_MESSAGING_CHANNEL,
  type MessagingAppEntry,
  type MessagingChannelContribution,
} from '../messaging/MessagingAppsSection';
import {
  useMessagingThisComputer,
  type MessagingThisComputerState,
} from '../messaging/messaging-apps-host';
import {
  DISCORD_ADD_TO_DISCORD_LABEL,
  DISCORD_ADD_TO_SERVER_TEXT,
  DISCORD_CARD_TITLE,
  DISCORD_CONNECTED_ANNOUNCEMENT,
  DISCORD_CONNECT_DIALOG_TEXT,
  DISCORD_CONNECT_DIALOG_TITLE,
  DISCORD_CONNECT_ROW_TEXT,
  DISCORD_CONTINUE_IN_BROWSER_TEXT,
  DISCORD_NO_COMPUTER_TEXT,
  DISCORD_LOG_IN_LABEL,
  DISCORD_UNNAMED_ACCOUNT_LABEL,
  DISCORD_UNNAMED_ACCOUNT_PHRASE,
  discordAttentionText,
  discordCallbackOutcomeText,
  discordChangeComputerText,
  discordLinkTitle,
  discordMoveRefusalText,
  discordOfflineText,
  discordStartRefusalText,
} from './discord-link-copy';
import {
  useDiscordLinks,
  type DiscordLinksController,
} from './use-discord-links';

// ---------------------------------------------------------------------------
// Discord's rows in Settings → Connections → Messaging apps (CAN-9007), as
// the approved mockups draw them (A1, A2, B1, D1–D4, E1, E3):
// - Connected: the person's one Discord account, "{name} · Discord", with
//   one line of state and at most one fix button: the computer its messages
//   start work on; paused, with Resume; offline, with Change computer; not
//   listening on the desktop that is its computer, with Turn on; or why it
//   needs attention. Its More menu holds Pause, Change computer and
//   Disconnect.
// - Available: "Discord" with Connect, which opens Connect Discord: a
//   computer picker, the Add to Discord link, and Log in with Discord.
// Sign-in finishes in the browser on either host; the section reads again
// until the link lands, and a `?discord=` outcome from the callback shows
// once. One Discord account reaches one computer. Where Discord isn't
// offered (its flag, or no bot here), or it's unavailable with nothing
// linked, Discord has no rows.
// ---------------------------------------------------------------------------

type QuietOutcome = Exclude<DiscordLinkOutcome, 'linked'>;

function isOutcome(value: string): value is DiscordLinkOutcome {
  return DISCORD_LINK_OUTCOMES.some((outcome) => outcome === value);
}

/** The `?discord=` outcome, read once and removed from the address. */
function useCallbackOutcome(): {
  readonly outcome: QuietOutcome | null;
  readonly linked: boolean;
  readonly dismiss: () => void;
} {
  const params = useSettingsSearchParams();
  const router = useSettingsRouter();
  const pathname = useSettingsPathname();
  const raw = params.get('discord');
  const [outcome, setOutcome] = useState<QuietOutcome | null>(null);
  const [linked, setLinked] = useState(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  useEffect(() => {
    if (raw === null) return;
    if (isOutcome(raw)) {
      if (raw === 'linked') setLinked(true);
      else setOutcome(raw);
    }
    const next = new URLSearchParams(paramsRef.current.toString());
    next.delete('discord');
    const query = next.toString();
    router.replace(query === '' ? pathname : `${pathname}?${query}`, {
      scroll: false,
    });
  }, [raw, router, pathname]);
  const dismiss = useCallback((): void => setOutcome(null), []);
  return { outcome, linked, dismiss };
}

function isThisComputer(
  computer: DiscordLinkComputer,
  thisDeviceId: string | null,
): boolean {
  return (
    thisDeviceId !== null &&
    computer.deviceId !== undefined &&
    computer.deviceId === thisDeviceId
  );
}

function computerOption(
  computer: DiscordLinkComputer,
  thisDeviceId: string | null,
): MessagingComputerOption {
  const name = isThisComputer(computer, thisDeviceId)
    ? `${MESSAGING_THIS_COMPUTER_OPTION_LABEL} (${computer.name})`
    : computer.name;
  return {
    value: computer.remoteId,
    label: computer.online ? name : `${name} (offline)`,
    online: computer.online,
  };
}

/** The picker's computers: this one first, then online ones. */
function computerOptions(
  computers: readonly DiscordLinkComputer[],
  thisDeviceId: string | null,
  except?: string,
): readonly MessagingComputerOption[] {
  return [...computers]
    .filter((computer) => computer.remoteId !== except)
    .sort(
      (a, b) =>
        Number(isThisComputer(b, thisDeviceId)) -
          Number(isThisComputer(a, thisDeviceId)) ||
        Number(b.online) - Number(a.online),
    )
    .map((computer) => computerOption(computer, thisDeviceId));
}

function accountLabel(link: DiscordAccountLink): string {
  return link.username.trim() || DISCORD_UNNAMED_ACCOUNT_LABEL;
}

function accountPhrase(link: DiscordAccountLink): string {
  return link.username.trim() || DISCORD_UNNAMED_ACCOUNT_PHRASE;
}

interface RowContext {
  readonly controller: DiscordLinksController;
  readonly computers: readonly DiscordLinkComputer[];
  readonly thisComputer: MessagingThisComputerState;
  readonly available: boolean;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onConnect: () => void;
  readonly onChangeComputer: (link: DiscordAccountLink) => void;
  readonly onDisconnect: (link: DiscordAccountLink) => void;
}

function LinkRow({
  link,
  context,
  children,
}: {
  readonly link: DiscordAccountLink;
  readonly context: RowContext;
  readonly children?: ReactNode;
}): JSX.Element {
  const { controller, computers, thisComputer, available } = context;
  const [turningOn, setTurningOn] = useState(false);
  const busy = controller.busyLinkId === link.linkId;
  const moving = controller.movingLinkId === link.linkId;
  const here = isThisComputer(link.computer, thisComputer.deviceId);
  const listening = thisComputer.listening('discord');
  const canChange =
    computerOptions(computers, thisComputer.deviceId, link.computer.remoteId)
      .length > 0 && link.status !== 'needs_attention';
  const unpaired =
    link.status === 'needs_attention' &&
    link.attentionReason === 'desktop_unpaired';
  const canMoveUnpaired =
    unpaired &&
    computerOptions(computers, thisComputer.deviceId, link.computer.remoteId)
      .length > 0;
  const offline = link.status === 'active' && !here && !link.computer.online;
  const notListeningHere =
    here &&
    link.status === 'active' &&
    listening === false &&
    thisComputer.setListening !== undefined;
  const changeIsTheFix = (offline && canChange) || canMoveUnpaired;

  let state: ReactNode;
  let fix: ReactNode = undefined;
  const attention = link.status === 'needs_attention';
  if (!available) state = messagingChannelUnavailableText('discord');
  else if (attention) {
    state = discordAttentionText(link.attentionReason);
    if (!canMoveUnpaired)
      fix = (
        <Button
          size="compact"
          variant="secondary"
          onClick={context.onConnect}
          data-testid="discord-link-connect-again"
        >
          Connect again
        </Button>
      );
  } else if (link.status === 'paused') {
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
        data-testid="discord-link-resume"
      >
        {MESSAGING_RESUME_LABEL}
      </Button>
    );
  } else if (notListeningHere) {
    state = messagingNotListeningHereText('discord');
    fix = (
      <Button
        size="compact"
        variant="secondary"
        aria-disabled={turningOn}
        aria-busy={turningOn}
        onClick={() => {
          if (turningOn) return;
          setTurningOn(true);
          void context.changeListening(true).finally(() => setTurningOn(false));
        }}
        data-testid="discord-link-turn-on"
      >
        {MESSAGING_TURN_ON_LABEL}
      </Button>
    );
  } else if (offline) state = discordOfflineText(link.computer.name);
  else state = messagingStartsWorkText(here ? null : link.computer.name);
  if (available && changeIsTheFix)
    fix = (
      <Button
        size="compact"
        variant="secondary"
        onClick={() => context.onChangeComputer(link)}
        data-testid="discord-link-change-fix"
      >
        {MESSAGING_CHANGE_COMPUTER_LABEL}
      </Button>
    );
  const name = accountLabel(link);
  return (
    <MessagingAppRow
      channel="discord"
      title={discordLinkTitle(name)}
      privateTitle
      state={state}
      attention={attention && available}
      working={
        available && link.status === 'active' && !notListeningHere && !offline
      }
      fix={fix}
      status={link.status}
      testIdPrefix="discord-link"
      menuName={name}
      menuFallbackName="this Discord account"
      menu={{
        paused: link.status === 'active' ? false : undefined,
        onPause: (): void => {
          if (!busy && !moving) void controller.setPaused(link.linkId, true);
        },
        onChangeComputer:
          canChange && !changeIsTheFix
            ? (): void => context.onChangeComputer(link)
            : undefined,
        onDisconnect: (): void => {
          if (!busy && !moving) context.onDisconnect(link);
        },
      }}
    >
      {children}
    </MessagingAppRow>
  );
}

function ConnectDialog({
  controller,
  computers,
  installUrl,
  changeListening,
  onClose,
}: {
  readonly controller: DiscordLinksController;
  readonly computers: readonly DiscordLinkComputer[];
  readonly installUrl: string | null;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const host = useSettingsHost();
  const navigation = host.useNavigation();
  const thisComputer = useMessagingThisComputer();
  const options = computerOptions(computers, thisComputer.deviceId);
  const [picked, setPicked] = useState<string | null>(() =>
    firstOnlineComputer(options),
  );
  const value = picked ?? options[0]?.value ?? null;
  return (
    <MessagingConnectDialog
      title={DISCORD_CONNECT_DIALOG_TITLE}
      testIdPrefix="discord-link"
      message={DISCORD_CONNECT_DIALOG_TEXT}
      computers={{ options, value, onChange: setPicked }}
      footnote={
        installUrl === null ? undefined : (
          <span data-testid="discord-link-add-first">
            {DISCORD_ADD_TO_SERVER_TEXT}{' '}
            <Button
              onClick={() => navigation.openExternal(installUrl)}
              variant="link"
              data-settings-control="link"
              data-testid="discord-link-add-to-discord"
            >
              {DISCORD_ADD_TO_DISCORD_LABEL}
            </Button>
          </span>
        )
      }
      confirmLabel={DISCORD_LOG_IN_LABEL}
      confirmDisabled={value === null}
      busy={controller.connecting}
      busyLabel="Opening Discord…"
      onConfirm={() => {
        if (value === null) return;
        const target = computers.find(
          (computer) => computer.remoteId === value,
        );
        void controller.connect(value).then((opened) => {
          if (!opened) return;
          onClose();
          // Connecting this computer turns its listening on, silently, as
          // Connect always has (it also allows incoming control).
          if (
            target !== undefined &&
            isThisComputer(target, thisComputer.deviceId) &&
            thisComputer.listening('discord') !== true
          )
            void changeListening(true);
        });
      }}
      onCancel={onClose}
      error={
        controller.connectState.kind === 'start_refused'
          ? discordStartRefusalText(controller.connectState.reason)
          : null
      }
      errorSource="discord-link-start"
    />
  );
}

function ChangeComputerDialog({
  link,
  computers,
  controller,
  changeListening,
  onClose,
}: {
  readonly link: DiscordAccountLink;
  readonly computers: readonly DiscordLinkComputer[];
  readonly controller: DiscordLinksController;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const thisComputer = useMessagingThisComputer();
  const blockClass = privacy.blockClassName || undefined;
  return (
    <MessagingChangeComputerDialog
      who={
        <span className={blockClass}>
          {discordChangeComputerText(accountPhrase(link))}
        </span>
      }
      options={computerOptions(
        computers,
        thisComputer.deviceId,
        link.computer.remoteId,
      )}
      saving={controller.movingLinkId === link.linkId}
      onSave={async (value) => {
        const outcome = await controller.move(link.linkId, value);
        if (outcome === 'refused') return false;
        onClose();
        const target = computers.find(
          (computer) => computer.remoteId === value,
        );
        if (
          outcome === 'moved' &&
          target !== undefined &&
          isThisComputer(target, thisComputer.deviceId) &&
          thisComputer.listening('discord') !== true
        )
          void changeListening(true);
        return true;
      }}
      onCancel={() => {
        if (controller.connectState.kind === 'move_refused')
          controller.dismissConnectNotice();
        onClose();
      }}
      error={
        controller.connectState.kind === 'move_refused'
          ? discordMoveRefusalText(controller.connectState.reason)
          : null
      }
      errorSource="discord-link-move"
      testIdPrefix="discord-link"
    />
  );
}

function DisconnectDialog({
  link,
  controller,
  changeListening,
  onClose,
}: {
  readonly link: DiscordAccountLink;
  readonly controller: DiscordLinksController;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const thisComputer = useMessagingThisComputer();
  const busy = controller.busyLinkId === link.linkId;
  const blockClass = privacy.blockClassName || undefined;
  return (
    <SettingsConfirmDialog
      title={messagingDisconnectTitle('discord')}
      message={
        <>
          Messages from{' '}
          <span className={blockClass}>{accountPhrase(link)}</span> stop
          reaching <span className={blockClass}>{link.computer.name}</span>. You
          can connect again any time.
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
          // Disconnecting stops this computer listening for Discord, the
          // reverse of what Connect turned on.
          if (
            thisComputer.setListening !== undefined &&
            thisComputer.listening('discord') === true &&
            isThisComputer(link.computer, thisComputer.deviceId)
          )
            void changeListening(false);
        });
      }}
      onCancel={() => {
        controller.clearActionError();
        onClose();
      }}
      dataTestId="discord-link-disconnect-dialog"
      errorMessage={controller.actionError?.copy}
      errorSource="discord-link-remove"
      errorDetails={controller.actionError?.details}
    />
  );
}

export interface DiscordMessagingAppProps {
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /** Whether the page offers Discord; without it Discord has no rows. */
  readonly offered: boolean;
  /** Renders the section with Discord's contribution. */
  readonly children: (discord: MessagingChannelContribution) => ReactNode;
}

/**
 * Discord's part of Messaging apps. Not offered, it contributes nothing and
 * reads nothing; offered, it reads the person's link and contributes its
 * rows and dialogs.
 */
export function DiscordMessagingApp({
  userId,
  offered,
  children,
}: DiscordMessagingAppProps): JSX.Element {
  if (!offered) return <>{children(NO_MESSAGING_CHANNEL)}</>;
  return (
    <OfferedDiscordMessagingApp userId={userId}>
      {children}
    </OfferedDiscordMessagingApp>
  );
}

function OfferedDiscordMessagingApp({
  userId,
  children,
}: {
  readonly userId: string;
  readonly children: (discord: MessagingChannelContribution) => ReactNode;
}): JSX.Element {
  const controller = useDiscordLinks({ userId });
  const { outcome, linked, dismiss } = useCallbackOutcome();
  const thisComputer = useMessagingThisComputer();
  const [connectOpen, setConnectOpen] = useState(false);
  const [changingLinkId, setChangingLinkId] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<DiscordAccountLink | null>(
    null,
  );
  const [listenFailed, setListenFailed] = useState(false);
  const changeListening = (listening: boolean): Promise<void> => {
    const { setListening } = thisComputer;
    if (setListening === undefined) return Promise.resolve();
    setListenFailed(false);
    return setListening('discord', listening).catch(() =>
      setListenFailed(true),
    );
  };
  const data = controller.data;
  const computers = data?.computers ?? [];
  const links = data?.links ?? [];
  const announcements = controller.connectedCount + (linked ? 1 : 0);
  const { connectState } = controller;
  const cardActionError =
    disconnecting === null ? controller.actionError : null;

  const notices = (
    <>
      {outcome === null ? null : (
        <Notice
          intent={outcome === 'cancelled' ? 'neutral' : 'attention'}
          onDismiss={dismiss}
          data-testid="discord-link-outcome"
        >
          {discordCallbackOutcomeText(outcome)}
        </Notice>
      )}
      {connectState.kind === 'start_refused' && !connectOpen ? (
        <Notice
          intent="destructive"
          errorSource="discord-link-start"
          onDismiss={controller.dismissConnectNotice}
          data-testid="discord-link-start-refused"
        >
          {discordStartRefusalText(connectState.reason)}
        </Notice>
      ) : null}
      {connectState.kind === 'move_refused' && changingLinkId === null ? (
        <Notice
          intent="destructive"
          errorSource="discord-link-move"
          onDismiss={controller.dismissConnectNotice}
          data-testid="discord-link-move-refused"
        >
          {discordMoveRefusalText(connectState.reason)}
        </Notice>
      ) : null}
      {cardActionError === null ? null : (
        <ErrorBanner
          errorSource="discord-link-action"
          className=""
          error={cardActionError.copy}
          details={cardActionError.details}
        />
      )}
      {listenFailed ? (
        <ErrorBanner
          errorSource="discord-link-listen"
          className=""
          error={messagingListenSaveFailedText('discord')}
        />
      ) : null}
    </>
  );
  const changingLink =
    links.find((link) => link.linkId === changingLinkId) ?? null;
  const overlays = (
    <>
      <p
        role="status"
        className="sr-only"
        data-testid="discord-link-announcement"
      >
        {announcements === 0 ? null : (
          <span key={announcements}>{DISCORD_CONNECTED_ANNOUNCEMENT}</span>
        )}
      </p>
      {connectOpen && data !== null ? (
        <ConnectDialog
          controller={controller}
          computers={computers}
          installUrl={data.installUrl}
          changeListening={changeListening}
          onClose={() => {
            if (controller.connectState.kind === 'start_refused')
              controller.dismissConnectNotice();
            setConnectOpen(false);
          }}
        />
      ) : null}
      {changingLink === null ? null : (
        <ChangeComputerDialog
          link={changingLink}
          computers={computers}
          controller={controller}
          changeListening={changeListening}
          onClose={() => setChangingLinkId(null)}
        />
      )}
      {disconnecting === null ? null : (
        <DisconnectDialog
          link={disconnecting}
          controller={controller}
          changeListening={changeListening}
          onClose={() => setDisconnecting(null)}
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
              key: 'discord-connect',
              connected: false,
              row: (
                <MessagingAppRow
                  channel="discord"
                  title={DISCORD_CARD_TITLE}
                  state={DISCORD_CONNECT_ROW_TEXT}
                  // The links weren't read, so the row can't say whether
                  // any is connected.
                  dot={null}
                  testIdPrefix="discord-link-ready"
                >
                  <ErrorBanner
                    errorSource="discord-link-load"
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

  // Unavailable with nothing linked: hidden, not grayed out.
  if (!data.available && links.length === 0)
    return <>{children({ entries: [], overlays, loading: false })}</>;

  const context: RowContext = {
    controller,
    computers,
    thisComputer,
    available: data.available,
    changeListening,
    onConnect: () => setConnectOpen(true),
    onChangeComputer: (link) => setChangingLinkId(link.linkId),
    onDisconnect: setDisconnecting,
  };
  const entries: MessagingAppEntry[] = links.map((link, index) => ({
    key: `discord-link-${link.linkId}`,
    connected: true,
    row: (
      <LinkRow link={link} context={context}>
        {index === 0 ? notices : null}
      </LinkRow>
    ),
  }));
  // A host that runs on a computer knows which one is itself; one that
  // doesn't (web) points to how to get one instead, as the section does.
  const runsOnComputer = thisComputer.deviceId !== null;
  const noComputer = computers.length === 0;
  if (links.length === 0 && data.available && !(noComputer && !runsOnComputer))
    entries.push({
      key: 'discord-connect',
      connected: false,
      row: (
        <MessagingAppRow
          channel="discord"
          title={DISCORD_CARD_TITLE}
          state={
            connectState.kind === 'continue_in_browser' ? (
              <span
                role="status"
                data-testid="discord-link-continue-in-browser"
              >
                {DISCORD_CONTINUE_IN_BROWSER_TEXT}
              </span>
            ) : noComputer ? (
              DISCORD_NO_COMPUTER_TEXT
            ) : (
              DISCORD_CONNECT_ROW_TEXT
            )
          }
          testIdPrefix="discord-link-ready"
          fix={
            noComputer ? undefined : (
              <Button
                size="compact"
                variant="secondary"
                loading={controller.connecting}
                loadingLabel="Connecting…"
                loadingSpinnerOnly
                onClick={() => {
                  if (!controller.connecting) setConnectOpen(true);
                }}
                data-testid="discord-link-connect"
              >
                Connect
              </Button>
            )
          }
        >
          {notices}
        </MessagingAppRow>
      ),
    });
  return (
    <>
      {children({
        entries,
        overlays,
        loading: false,
        noComputer: links.length === 0 && noComputer && !runsOnComputer,
      })}
    </>
  );
}
