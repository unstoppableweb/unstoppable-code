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

// ---------------------------------------------------------------------------
// Slack's rows in Settings → Connections → Messaging apps (CAN-7606,
// CAN-9004): link a Slack account to this account and one computer paired
// for agents.
//
// Slack contributes its rows to the shared section, which puts them in its
// two lists (the design review, 2026-12-03):
// - Connected: one row per linked workspace, "{workspace} · Slack", with one
//   line of state and at most one fix button:
//   - active: the computer its mentions start work on;
//   - paused: says so, with Resume;
//   - needs attention: why, in the attention ink, with the one button that
//     fixes it (Connect again, Add to Slack, Change computer for an unpaired
//     computer);
//   - not listening, on the desktop that is its computer: Turn on, the only
//     listening control there is;
//   - offline computer: Use this computer on a desktop that isn't it, else
//     Change computer.
//   Its More menu holds Pause or Resume, Change computer and Disconnect.
// - Available: "Slack" with Connect, or, once a workspace is linked,
//   "Another Slack workspace" with Connect. Its one line says a connect is
//   waiting on the browser, a link moved to another computer, or the last
//   attempt's quiet outcome.
// Connect and Change computer are dialogs. The bot's setup link
// (`?slack=connect`) opens Connect; its offline reply (`?slack=change`)
// opens Change computer. A `?slack=` outcome shows once and leaves the
// address. A failure shows under Slack's first row while it is news.
// Where Slack is unavailable for the account and nothing is linked, Slack
// has no rows.
// ---------------------------------------------------------------------------

const SLACK_INSTALL_PATH = '/slack';

/**
 * Opens the public Add to Slack page (`/slack`) in the browser; on desktop
 * the host opens it signed in.
 */
export function useOpenSlackInstall(): () => void {
  const host = useSettingsHost();
  const navigation = host.useNavigation();
  return (): void =>
    navigation.openExternal(`${host.webOrigin()}${SLACK_INSTALL_PATH}`);
}

/** The `?slack=` outcome, read once and removed from the address. */
function useCallbackOutcome(): {
  readonly outcome: SlackCallbackNoticeOutcome | null;
  readonly dismiss: () => void;
  /** Sign in with Slack came back with a new link. */
  readonly linked: boolean;
  /** The bot's offline reply: open Change computer. */
  readonly changeRequested: boolean;
  /** The bot's setup link: open Connect. */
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

/**
 * An outcome that is news, not a problem (a cancelled sign-in, Slack not
 * offered): Slack's Connect row says it in its one line instead of a notice.
 */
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
  /** Change computer is open and says its own refusal. */
  readonly moveInDialog: boolean;
}): JSX.Element | null {
  const brand = useSettingsBrand();
  const state = controller.connectState;
  if (moveInDialog && state.kind === 'move_refused') return null;
  switch (state.kind) {
    case 'idle':
    // Slack's Connect row says these two in its one line of state.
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

/** Whether a link's computer is the one this desktop runs on. */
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

/** The desktop picker's entry for the computer it runs on. */
const THIS_COMPUTER_OPTION = 'this-computer';

/** The workspace's name, or `unnamed` when Slack hasn't reported one. */
function workspaceLabel(link: SlackAccountLink, unnamed: string): string {
  return link.workspaceName.trim() || unnamed;
}

function computerLabel(computer: SlackLinkComputer): string {
  return computer.online ? computer.name : `${computer.name} (offline)`;
}

/**
 * Where Change computer can move a link: the person's other computers paired
 * for agents, online ones first so the dialog starts on one that can take
 * mentions, and, on a desktop that isn't the link's computer, "This
 * computer" before them. This desktop is offered even before it's paired:
 * moving there then runs its one-click Connect.
 */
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

/** The link's computer was unpaired: moving it is the fix. */
function isUnpairedLink(link: SlackAccountLink): boolean {
  return (
    link.status === 'needs_attention' &&
    link.attentionReason === 'desktop_unpaired'
  );
}

/**
 * Change computer is offered for a working link (active or paused), or one
 * whose computer was unpaired, when there's somewhere to move it. Another
 * attention reason has its own fix, which moving wouldn't change.
 */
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

/**
 * Moves a link to the computer picked by value, resolving whether the dialog
 * is done. On desktop, "This computer" moves it here when this computer is
 * paired and turns listening on, else runs the one-click Connect, which
 * pairs it and signs in to Slack again. Starting Connect counts as done: the
 * dialog closes and the section shows Connect's progress and outcome. So
 * does a link that ended meanwhile: the refresh drops its row.
 */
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
      // changeListening shows its own failure under Slack's first row.
      await changeListening(true);
    return outcome !== 'refused';
  };
}

/** What one linked workspace's row needs from the section. */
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
  /** Notices under the row, when it is Slack's first. */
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
  // This desktop is the linked computer and isn't listening: the link is
  // fine, so the fix is here, not another Slack sign-in.
  const notListeningHere =
    here &&
    link.status === 'active' &&
    thisComputer.listening === false &&
    setListening !== undefined;
  const attention = link.status === 'needs_attention';
  const paused = link.status === 'paused';
  // The linked computer is off: mentions can't start work until it's back
  // or the link moves. A desktop knows it's on itself.
  const offline = link.status === 'active' && !here && !link.computer.online;
  // On a desktop that isn't the offline computer, the one-click fix.
  const useThisComputer = offline && hostConnectsItself;
  const unpaired = isUnpairedLink(link);
  // Offline or unpaired, moving is the fix, so Change computer is the row's
  // button, unless Use this computer already is. On any other link that can
  // move it sits in the More menu, so a row shows at most the one button
  // that fixes it.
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
            // `null` is this computer, which the desktop connects itself.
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

  // With a fix button, the line says what's wrong and the button what to do.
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
        // A paused row's fix is Resume, so its menu doesn't repeat it.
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

/**
 * The computer web's picker starts at, so a reload shows one where the
 * choice is clear: the computer the newest link uses while it's online, else
 * the only one online, else the linked one, else the only one. With several
 * and no link, the person picks; guessing could run their mentions on the
 * wrong computer.
 */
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

/**
 * The computer Connect would link. On web, a computer picked from those
 * paired for agents, starting at {@link defaultWebComputer}. On desktop, this
 * computer (`remoteId: null`) unless another is picked.
 */
function usePickedComputer(
  controller: SlackLinksController,
  links: readonly SlackAccountLink[],
  computers: readonly SlackLinkComputer[],
): {
  readonly options: readonly MessagingComputerOption[];
  readonly value: string | null;
  readonly pick: (value: string) => void;
  /** `undefined` while web has nothing picked. */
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
      // One computer needs no picker.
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
    // With no other computer, Connect links this one and needs no picker.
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

/**
 * Connect Slack, as a dialog: the consent line, the Add to Slack line for a
 * workspace without the app, and the computer picker where there's a
 * choice. Connecting closes it; Slack's Connect row then says it waits on
 * the browser, and a refusal shows under Slack's first row. An agent's Slack
 * tab names its computer (`computer`), so it offers no picker.
 */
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
  /** The computer to link, `remoteId: null` for this one; absent, a pick. */
  readonly computer?: {
    readonly remoteId: string | null;
    readonly name: string | null;
  };
  readonly onClose: () => void;
}): JSX.Element {
  const brand = useSettingsBrand();
  const openSlackInstall = useOpenSlackInstall();
  const picker = usePickedComputer(controller, links, computers);
  const target = computer ?? picker.target;
  return (
    <MessagingConnectDialog
      title={SLACK_CONNECT_DIALOG_TITLE}
      testIdPrefix="slack-link"
      message={
        <span data-testid="slack-link-consent">
          {slackConsentText(
            target === undefined
              ? SLACK_CONSENT_UNPICKED
              : (target.name ?? SLACK_CONSENT_THIS_COMPUTER),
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
          // Disconnecting this desktop's last link also stops it listening,
          // the reverse of what Connect Slack turned on. Another workspace's
          // link to this computer keeps it listening.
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

/** Where Start a task goes: the new task page. */
const NEW_TASK_PATH = '/chat';

/**
 * Rendered by the Connections page where Slack isn't offered. Arriving from
 * a Slack link (`?slack=`, such as the bot's setup link) says why there's no
 * Slack row and offers the way to give agents work without it. It has no
 * close button: where nothing else is offered, it is the whole page.
 */
export function SlackSectionAbsent(): JSX.Element | null {
  const params = useSettingsSearchParams();
  const router = useSettingsRouter();
  // Read once: the address may change under the page later.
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
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /** Whether the page offers Slack; without it Slack has no rows. */
  readonly offered: boolean;
  /** Renders the section with Slack's contribution. */
  readonly children: (slack: MessagingChannelContribution) => ReactNode;
}

/**
 * Slack's part of Messaging apps. Not offered, it contributes nothing and
 * reads nothing; offered, it reads the person's links and contributes their
 * rows and dialogs.
 */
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
  // First, so a desktop connect intent leaves the address before the
  // outcome reader rewrites it.
  const controller = useSlackLinks({ userId });
  const { outcome, dismiss, linked, changeRequested, connectRequested } =
    useCallbackOutcome();
  const slackHost = useSlackLinkHost();
  const brand = useSettingsBrand();
  const thisComputer = useSlackThisComputer();
  // A new link lands quietly (the new row shows it), so a polite status
  // says it. Each landing replaces the node, so a second one is read too.
  const announcements = controller.connectedCount + (linked ? 1 : 0);
  const [disconnecting, setDisconnecting] = useState<SlackAccountLink | null>(
    null,
  );
  const [changingLinkId, setChangingLinkId] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [listenFailed, setListenFailed] = useState(false);
  // Every listening change clears the last failure and reports its own.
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

  // The bot's setup link opens Connect, once per request: a desktop Settings
  // page kept mounted and hidden runs this again when shown, and a dialog
  // the person closed stays closed.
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

  // The link the bot's offline reply is about: one whose computer is off,
  // else the newest that can move. Opened once, the first time one reads.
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
  // A quiet outcome is about the last attempt, so the next one clears it.
  const quietOutcome = isQuietOutcome(outcome) ? outcome : null;
  useEffect(() => {
    if (connectKind !== 'idle' && quietOutcome !== null) dismiss();
  }, [connectKind, quietOutcome, dismiss]);
  // Slack's Connect row's one line: what Slack waits on, else where Change
  // computer moved a link, else the last attempt's quiet outcome.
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
    // Rendered empty first, so the text that lands in it is read.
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
                  // The links weren't read, so the row can't say whether
                  // any is connected.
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

  // Unavailable for this account with nothing linked: Slack has no rows
  // (the design review: an unavailable channel is hidden, not grayed out).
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
        // The refusal was said here; it doesn't follow the person back to
        // the row.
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
