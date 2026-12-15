'use client';

import { useEffect, useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  CopyButton,
  DialogModal,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import type {
  TelegramAccountLink,
  TelegramLinkComputer,
} from '@canopy/protocol/settings/account-telegram-link';
import {
  SettingsConfirmDialog,
  useSettingsBrand,
  useSettingsHost,
  useSettingsPrivacy,
} from '../host';
import {
  MESSAGING_PAUSED_TEXT,
  MESSAGING_RESUME_LABEL,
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
  messagingThisComputerSetupFailedText,
  resolveChannelComputer,
  withThisComputerOption,
  type MessagingThisComputerSetupRefusal,
} from '../messaging/this-computer-setup';
import { useChannelSetupAttempts } from '../messaging/use-channel-setup-attempts';
import {
  TELEGRAM_CARD_TITLE,
  TELEGRAM_CONNECTED_ANNOUNCEMENT,
  TELEGRAM_CONNECT_AGAIN_LABEL,
  TELEGRAM_CONNECT_DIALOG_TITLE,
  TELEGRAM_CONNECT_LABEL,
  TELEGRAM_DIDNT_OPEN,
  TELEGRAM_FINISH_TITLE,
  TELEGRAM_LINK_EXPIRED_TEXT,
  TELEGRAM_MOVE_FAILED_TEXT,
  TELEGRAM_MOVE_UNPAIRED_TEXT,
  TELEGRAM_NO_COMPUTER_TEXT,
  TELEGRAM_OPEN_LABEL,
  TELEGRAM_START_AGAIN_LABEL,
  TELEGRAM_UNNAMED_ACCOUNT,
  TELEGRAM_UNNAMED_ACCOUNT_PHRASE,
  telegramAttentionText,
  telegramChangeComputerWho,
  telegramConnectRowText,
  telegramConsentText,
  telegramFinishText,
  telegramLinkTitle,
  telegramOfflineText,
  telegramShortLink,
  telegramStartRefusalText,
  telegramThisComputerOption,
} from './telegram-link-copy';
import {
  useTelegramLinks,
  type TelegramLinksController,
} from './use-telegram-links';

// ---------------------------------------------------------------------------
// Telegram's rows in Settings → Connections → Messaging apps (CAN-9005), the
// same on desktop and web (the CAN-9002 mockups):
// - Available: "Telegram", "Message the … bot to start work on this
//   computer", with Connect. Connect is a two-step dialog: choose the
//   computer and Open Telegram, then "Finish in Telegram" while the person
//   taps Start there; the dialog closes when the link lands.
// - Connected: "@name · Telegram" with one line of state and at most one
//   fix button: the computer its messages start work on; paused with
//   Resume; this desktop not listening with Turn on; the computer offline,
//   or no longer set up for agents, with Change computer; or Telegram
//   unavailable. The More menu holds Pause, Change computer and Disconnect.
// One Telegram account reaches one computer, and an account holds one
// Telegram link, so a connected Telegram has no Connect row. Where Telegram
// is unavailable for the account and nothing is linked, it has no rows.
// On a desktop, this computer is always a choice, set up for agents or not:
// choosing it runs the setup every channel shares (listening for Telegram,
// Allow incoming, and a prompt-free pairing for agents) and waits for it
// before the deep link is made, as Connect Slack does. Disconnecting this
// desktop's link turns listening off again.
// ---------------------------------------------------------------------------

function isThisComputer(
  computer: TelegramLinkComputer,
  deviceId: string | null,
): boolean {
  return (
    deviceId !== null &&
    computer.deviceId !== undefined &&
    computer.deviceId !== null &&
    computer.deviceId === deviceId
  );
}

function accountLabel(link: TelegramAccountLink, unnamed: string): string {
  return link.accountName.trim() || unnamed;
}

/** The person's computers as a picker lists them: here first, then online. */
function listedComputerOptions(
  computers: readonly TelegramLinkComputer[],
  deviceId: string | null,
  exceptRemoteId: string | null,
): readonly MessagingComputerOption[] {
  return computers
    .filter((computer) => computer.remoteId !== exceptRemoteId)
    .map((computer) => {
      const here = isThisComputer(computer, deviceId);
      const name = here
        ? telegramThisComputerOption(computer.name)
        : computer.name;
      return {
        here,
        option: {
          value: computer.remoteId,
          label: computer.online || here ? name : `${name} (offline)`,
          online: computer.online || here,
        },
      };
    })
    .sort(
      (a, b) =>
        Number(b.here) - Number(a.here) ||
        Number(b.option.online) - Number(a.option.online),
    )
    .map((entry) => entry.option);
}

/**
 * The picker's options: on a desktop, this computer first even before it is
 * set up for agents, unless `exceptHere` (it already holds the link).
 */
function computerOptions(
  computers: readonly TelegramLinkComputer[],
  thisComputer: MessagingThisComputerState,
  exceptRemoteId: string | null,
  exceptHere = false,
): readonly MessagingComputerOption[] {
  const options = listedComputerOptions(
    computers,
    thisComputer.deviceId,
    exceptRemoteId,
  );
  if (exceptHere) return options;
  const listed = computers.some((computer) =>
    isThisComputer(computer, thisComputer.deviceId),
  );
  return withThisComputerOption(options, thisComputer, listed);
}

/** Whether a picker value is a listed computer that is this desktop. */
function isHereValue(
  value: string,
  computers: readonly TelegramLinkComputer[],
  deviceId: string | null,
): boolean {
  return computers.some(
    (computer) =>
      computer.remoteId === value && isThisComputer(computer, deviceId),
  );
}

/** Turns listening on when the computer picked is this desktop. */
function listenIfHere(
  remoteId: string,
  computers: readonly TelegramLinkComputer[],
  thisComputer: MessagingThisComputerState,
  changeListening: (listening: boolean) => Promise<void>,
): Promise<void> {
  const picked = computers.find((computer) => computer.remoteId === remoteId);
  if (
    picked === undefined ||
    !isThisComputer(picked, thisComputer.deviceId) ||
    thisComputer.setListening === undefined ||
    thisComputer.listening('telegram') === true
  )
    return Promise.resolve();
  return changeListening(true);
}

interface RowContext {
  readonly controller: TelegramLinksController;
  readonly computers: readonly TelegramLinkComputer[];
  readonly thisComputer: MessagingThisComputerState;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly available: boolean;
  readonly onConnect: () => void;
  readonly onChangeComputer: (link: TelegramAccountLink) => void;
  readonly onDisconnect: (link: TelegramAccountLink) => void;
}

function LinkRow({
  link,
  context,
  children,
}: {
  readonly link: TelegramAccountLink;
  readonly context: RowContext;
  readonly children?: ReactNode;
}): JSX.Element {
  const { controller, computers, thisComputer, changeListening, available } =
    context;
  const [turningOn, setTurningOn] = useState(false);
  const busy = controller.busyLinkId === link.linkId;
  const moving = controller.movingLinkId === link.linkId;
  const here = isThisComputer(link.computer, thisComputer.deviceId);
  const options = computerOptions(
    computers,
    thisComputer,
    link.computer.remoteId,
    here,
  );
  const unpaired =
    link.status === 'needs_attention' &&
    link.attentionReason === 'desktop_unpaired';
  const canChange =
    options.length > 0 &&
    (link.status === 'active' || link.status === 'paused' || unpaired);
  const notListeningHere =
    here &&
    link.status === 'active' &&
    thisComputer.listening('telegram') === false &&
    thisComputer.setListening !== undefined;
  const offline = link.status === 'active' && !here && !link.computer.online;
  const unavailableReason =
    link.attentionReason === 'not_enabled' ||
    link.attentionReason === 'client_disabled';
  const changeIsTheFix = available && canChange && (offline || unpaired);
  const name = accountLabel(link, TELEGRAM_UNNAMED_ACCOUNT);

  let state: ReactNode;
  let fix: ReactNode = undefined;
  let attention = false;
  if (!available || unavailableReason)
    state = messagingChannelUnavailableText('telegram');
  else if (link.status === 'needs_attention') {
    attention = true;
    state = telegramAttentionText(link.attentionReason, link.computer.name);
    if (!unpaired)
      fix = (
        <Button
          size="compact"
          variant="secondary"
          onClick={context.onConnect}
          data-testid="telegram-link-connect-again"
        >
          {TELEGRAM_CONNECT_AGAIN_LABEL}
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
        data-testid="telegram-link-resume"
      >
        {MESSAGING_RESUME_LABEL}
      </Button>
    );
  } else if (notListeningHere) {
    state = messagingNotListeningHereText('telegram');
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
        data-testid="telegram-link-turn-on"
      >
        {MESSAGING_TURN_ON_LABEL}
      </Button>
    );
  } else if (offline) {
    state = telegramOfflineText(link.computer.name);
  } else state = messagingStartsWorkText(here ? null : link.computer.name);

  if (changeIsTheFix)
    fix = (
      <Button
        size="compact"
        variant="secondary"
        onClick={() => context.onChangeComputer(link)}
        data-testid="telegram-link-change-fix"
      >
        Change computer
      </Button>
    );

  return (
    <MessagingAppRow
      channel="telegram"
      title={telegramLinkTitle(name)}
      privateTitle
      state={state}
      attention={attention}
      working={
        available &&
        !unavailableReason &&
        link.status === 'active' &&
        !notListeningHere &&
        !offline
      }
      fix={fix}
      status={link.status}
      testIdPrefix="telegram-link"
      menuName={name}
      menuFallbackName="this Telegram account"
      menu={{
        paused: link.status === 'active' ? false : undefined,
        onPause: (): void => {
          if (!busy && !moving) void controller.setPaused(link.linkId, true);
        },
        onChangeComputer:
          available && canChange && !changeIsTheFix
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

/** B1: choose the computer, then finish in Telegram. */
function ConnectDialog({
  controller,
  computers,
  botUsername,
  thisComputer,
  changeListening,
  onClose,
}: {
  readonly controller: TelegramLinksController;
  readonly computers: readonly TelegramLinkComputer[];
  readonly botUsername: string;
  readonly thisComputer: MessagingThisComputerState;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const brand = useSettingsBrand();
  const navigation = useSettingsHost().useNavigation();
  const options = computerOptions(computers, thisComputer, null);
  const [picked, setPicked] = useState<string | null>(() =>
    firstOnlineComputer(options),
  );
  const [preparing, setPreparing] = useState(false);
  const [setupError, setSetupError] =
    useState<MessagingThisComputerSetupRefusal | null>(null);
  const attempts = useChannelSetupAttempts();
  const close = (): void => {
    attempts.cancel();
    controller.cancelPending();
    controller.clearStartError();
    onClose();
  };
  /**
   * This computer is set up for agents first, and the deep link made only
   * once it is ready; any other computer is used as it is.
   */
  const connect = async (value: string): Promise<void> => {
    const wanted = attempts.begin();
    setSetupError(null);
    controller.clearStartError();
    setPreparing(true);
    const target = await resolveChannelComputer(
      'telegram',
      value,
      isHereValue(value, computers, thisComputer.deviceId),
      thisComputer,
    ).finally(() => setPreparing(false));
    // Closed while this computer was being set up: make no link.
    if (!wanted()) return;
    if (!target.ok) {
      setSetupError(target.reason);
      return;
    }
    const url = await controller.start(target.remoteId);
    if (url === null) return;
    if (!wanted()) {
      controller.cancelPending();
      return;
    }
    navigation.openExternal(url);
    // The setup already turned listening on; otherwise turn it on here.
    if (!target.setUp)
      void listenIfHere(
        target.remoteId,
        computers,
        thisComputer,
        changeListening,
      );
  };
  const { pending } = controller;
  if (pending !== null)
    return (
      <DialogModal
        title={TELEGRAM_FINISH_TITLE}
        subtitle={telegramFinishText(botUsername)}
        maxWidth="sm"
        onClose={close}
        dataTestId="telegram-link-finish-dialog"
        footer={
          <Button
            size="compact"
            onClick={close}
            data-testid="telegram-link-finish-cancel"
          >
            Cancel
          </Button>
        }
      >
        <div className="flex flex-wrap items-center gap-2 text-s">
          <span className="fg-secondary">{TELEGRAM_DIDNT_OPEN}</span>
          <Button
            variant="link"
            data-settings-control="link"
            onClick={() => navigation.openExternal(pending.url)}
            data-testid="telegram-link-open-again"
          >
            {telegramShortLink(botUsername)}
          </Button>
          <CopyButton
            value={pending.url}
            label="Copy"
            copiedLabel="Copied"
            size="compact"
            dataTestId="telegram-link-copy"
          />
        </div>
      </DialogModal>
    );
  const error =
    setupError !== null
      ? messagingThisComputerSetupFailedText(
          setupError,
          'telegram',
          brand.displayName,
        )
      : controller.startError !== null
        ? telegramStartRefusalText(controller.startError)
        : controller.expired
          ? TELEGRAM_LINK_EXPIRED_TEXT
          : null;
  return (
    <MessagingConnectDialog
      title={TELEGRAM_CONNECT_DIALOG_TITLE}
      testIdPrefix="telegram-link"
      message={telegramConsentText(brand.displayName)}
      computers={
        options.length > 0
          ? { options, value: picked, onChange: setPicked }
          : undefined
      }
      footnote={options.length === 0 ? TELEGRAM_NO_COMPUTER_TEXT : undefined}
      confirmLabel={
        controller.expired ? TELEGRAM_START_AGAIN_LABEL : TELEGRAM_OPEN_LABEL
      }
      confirmDisabled={picked === null}
      busy={preparing || controller.starting}
      busyLabel="Connecting…"
      onConfirm={() => {
        if (picked === null || preparing || controller.starting) return;
        void connect(picked);
      }}
      onCancel={close}
      error={error}
      errorSource="telegram-link-start"
    />
  );
}

function DisconnectDialog({
  link,
  controller,
  thisComputer,
  changeListening,
  onClose,
}: {
  readonly link: TelegramAccountLink;
  readonly controller: TelegramLinksController;
  readonly thisComputer: MessagingThisComputerState;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const blockClass = privacy.blockClassName || undefined;
  return (
    <SettingsConfirmDialog
      title={messagingDisconnectTitle('telegram')}
      message={
        <>
          Messages from{' '}
          <span className={blockClass}>
            {accountLabel(link, TELEGRAM_UNNAMED_ACCOUNT_PHRASE)}
          </span>{' '}
          stop reaching <span className={blockClass}>{link.computer.name}</span>
          . You can connect again any time.
        </>
      }
      confirmLabel="Disconnect"
      busyLabel="Disconnecting…"
      busy={controller.busyLinkId === link.linkId}
      destructive
      onConfirm={() => {
        void controller.remove(link.linkId).then((removed) => {
          if (!removed) return;
          onClose();
          // This desktop's only Telegram link is gone: stop listening, the
          // reverse of what connecting turned on.
          if (
            thisComputer.setListening !== undefined &&
            thisComputer.listening('telegram') === true &&
            isThisComputer(link.computer, thisComputer.deviceId)
          )
            void changeListening(false);
        });
      }}
      onCancel={() => {
        controller.clearActionError();
        onClose();
      }}
      dataTestId="telegram-link-disconnect-dialog"
      errorMessage={controller.actionError?.copy}
      errorSource="telegram-link-remove"
      errorDetails={controller.actionError?.details}
    />
  );
}

function ChangeComputerDialog({
  link,
  controller,
  computers,
  thisComputer,
  changeListening,
  onClose,
}: {
  readonly link: TelegramAccountLink;
  readonly controller: TelegramLinksController;
  readonly computers: readonly TelegramLinkComputer[];
  readonly thisComputer: MessagingThisComputerState;
  readonly changeListening: (listening: boolean) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element {
  const brand = useSettingsBrand();
  const [preparing, setPreparing] = useState(false);
  const [setupError, setSetupError] =
    useState<MessagingThisComputerSetupRefusal | null>(null);
  const attempts = useChannelSetupAttempts();
  const close = (): void => {
    attempts.cancel();
    controller.clearMoveError();
    onClose();
  };
  return (
    <MessagingChangeComputerDialog
      who={telegramChangeComputerWho(
        accountLabel(link, TELEGRAM_UNNAMED_ACCOUNT_PHRASE),
      )}
      options={computerOptions(
        computers,
        thisComputer,
        link.computer.remoteId,
        isThisComputer(link.computer, thisComputer.deviceId),
      )}
      saving={preparing || controller.movingLinkId === link.linkId}
      onSave={async (value) => {
        const wanted = attempts.begin();
        setSetupError(null);
        controller.clearMoveError();
        setPreparing(true);
        const target = await resolveChannelComputer(
          'telegram',
          value,
          isHereValue(value, computers, thisComputer.deviceId),
          thisComputer,
        ).finally(() => setPreparing(false));
        // Closed while this computer was being set up: move nothing.
        if (!wanted()) return false;
        if (!target.ok) {
          setSetupError(target.reason);
          return false;
        }
        const outcome = await controller.move(link.linkId, target.remoteId);
        if (outcome === 'refused') return false;
        if (outcome === 'moved' && !target.setUp)
          await listenIfHere(
            target.remoteId,
            computers,
            thisComputer,
            changeListening,
          );
        close();
        return true;
      }}
      onCancel={close}
      error={
        setupError !== null
          ? messagingThisComputerSetupFailedText(
              setupError,
              'telegram',
              brand.displayName,
            )
          : controller.moveError === null
            ? null
            : controller.moveError === 'computer_not_paired'
              ? TELEGRAM_MOVE_UNPAIRED_TEXT
              : TELEGRAM_MOVE_FAILED_TEXT
      }
      errorSource="telegram-link-move"
      testIdPrefix="telegram-link"
    />
  );
}

export interface TelegramMessagingAppProps {
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /** Whether the page offers Telegram; without it Telegram has no rows. */
  readonly offered: boolean;
  /** Renders the section with Telegram's contribution. */
  readonly children: (telegram: MessagingChannelContribution) => ReactNode;
}

/**
 * Telegram's part of Messaging apps. Not offered (its flag is off, or this
 * deployment has no bot), it contributes nothing and reads nothing.
 */
export function TelegramMessagingApp({
  userId,
  offered,
  children,
}: TelegramMessagingAppProps): JSX.Element {
  if (!offered) return <>{children(NO_MESSAGING_CHANNEL)}</>;
  return (
    <OfferedTelegramMessagingApp userId={userId}>
      {children}
    </OfferedTelegramMessagingApp>
  );
}

function OfferedTelegramMessagingApp({
  userId,
  children,
}: {
  readonly userId: string;
  readonly children: (telegram: MessagingChannelContribution) => ReactNode;
}): JSX.Element {
  const controller = useTelegramLinks({ userId });
  const brand = useSettingsBrand();
  const thisComputer = useMessagingThisComputer();
  const [connectOpen, setConnectOpen] = useState(false);
  const [changing, setChanging] = useState<TelegramAccountLink | null>(null);
  const [disconnecting, setDisconnecting] =
    useState<TelegramAccountLink | null>(null);
  const [listenFailed, setListenFailed] = useState(false);
  const changeListening = (listening: boolean): Promise<void> => {
    const { setListening } = thisComputer;
    if (setListening === undefined) return Promise.resolve();
    setListenFailed(false);
    return setListening('telegram', listening).catch(() =>
      setListenFailed(true),
    );
  };

  // The link landed while the dialog waited on Telegram: close it.
  const { connectedCount } = controller;
  useEffect(() => {
    if (connectedCount > 0) setConnectOpen(false);
  }, [connectedCount]);

  const data = controller.data;
  const computers = data?.computers ?? [];
  const links = data?.links ?? [];
  // Only a host that runs on a computer can change its listening.
  const onThisComputer = thisComputer.setListening !== undefined;

  const notices =
    controller.actionError !== null && disconnecting === null ? (
      <ErrorBanner
        errorSource="telegram-link-action"
        className=""
        error={controller.actionError.copy}
        details={controller.actionError.details}
      />
    ) : listenFailed ? (
      <ErrorBanner
        errorSource="telegram-link-listen"
        className=""
        error={messagingListenSaveFailedText('telegram')}
      />
    ) : null;

  const overlays = (
    <>
      <p
        role="status"
        className="sr-only"
        data-testid="telegram-link-announcement"
      >
        {connectedCount === 0 ? null : (
          <span key={connectedCount}>{TELEGRAM_CONNECTED_ANNOUNCEMENT}</span>
        )}
      </p>
      {connectOpen && data !== null ? (
        <ConnectDialog
          controller={controller}
          computers={computers}
          botUsername={data.botUsername}
          thisComputer={thisComputer}
          changeListening={changeListening}
          onClose={() => setConnectOpen(false)}
        />
      ) : null}
      {changing === null ? null : (
        <ChangeComputerDialog
          link={changing}
          controller={controller}
          computers={computers}
          thisComputer={thisComputer}
          changeListening={changeListening}
          onClose={() => setChanging(null)}
        />
      )}
      {disconnecting === null ? null : (
        <DisconnectDialog
          link={disconnecting}
          controller={controller}
          thisComputer={thisComputer}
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
              key: 'telegram-connect',
              connected: false,
              row: (
                <MessagingAppRow
                  channel="telegram"
                  title={TELEGRAM_CARD_TITLE}
                  state={telegramConnectRowText(
                    brand.displayName,
                    onThisComputer,
                  )}
                  // The links weren't read, so the row can't say whether
                  // any is connected.
                  dot={null}
                  testIdPrefix="telegram-link-ready"
                >
                  <ErrorBanner
                    errorSource="telegram-link-load"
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

  // Unavailable for the account with nothing linked: hidden, not grayed out.
  if (!data.available && links.length === 0)
    return <>{children({ entries: [], overlays, loading: false })}</>;

  const context: RowContext = {
    controller,
    computers,
    thisComputer,
    changeListening,
    available: data.available,
    onConnect: () => setConnectOpen(true),
    onChangeComputer: setChanging,
    onDisconnect: setDisconnecting,
  };
  const entries: MessagingAppEntry[] = links.map((link, index) => ({
    key: `telegram-link-${link.linkId}`,
    connected: true,
    row: (
      <LinkRow link={link} context={context}>
        {index === 0 ? notices : null}
      </LinkRow>
    ),
  }));
  // Web with no computer set up for agents: the section says how to get one.
  const noComputer = !onThisComputer && computers.length === 0;
  if (links.length === 0)
    entries.push({
      key: 'telegram-connect',
      connected: false,
      row: (
        <MessagingAppRow
          channel="telegram"
          title={TELEGRAM_CARD_TITLE}
          state={telegramConnectRowText(brand.displayName, onThisComputer)}
          testIdPrefix="telegram-link-ready"
          fix={
            <Button
              size="compact"
              variant="secondary"
              onClick={() => {
                controller.clearStartError();
                setConnectOpen(true);
              }}
              data-testid="telegram-link-connect"
            >
              {TELEGRAM_CONNECT_LABEL}
            </Button>
          }
        >
          {notices}
        </MessagingAppRow>
      ),
    });
  return <>{children({ entries, overlays, loading: false, noComputer })}</>;
}
