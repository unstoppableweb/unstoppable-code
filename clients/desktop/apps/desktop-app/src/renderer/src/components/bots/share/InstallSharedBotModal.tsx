import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  sharedBotAddChoice,
  type BotShareImportInspection,
  type BotShareInspectImportResponse,
  type SharedBotSource,
} from '@canopy/desktop-shared/lib/bot-share';
import type { DeepLinkShareOpenEvent } from '@canopy/desktop-shared/types';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  SHARED_BOT_DOCUMENT_VERSION,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import { SHARED_BOT_PREVIEW_COPY, SharedBotPreview } from '@canopy/ui-app/bots';
import {
  Button,
  DelayedLoadingPlaceholder,
  DialogModal,
  Skeleton,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { startHostedSettingsSignIn } from '@/components/settings/hosted/hosted-settings-sign-in';
import { sessionExpiryOf } from '@/hooks/useCanopyCloudSessionExpired';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import {
  refreshCanopyCloudAccountData,
  subscribeMainProcessAccountChanges,
} from '@/lib/canopyCloudAccountChange';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { brandText } from '@/lib/brand';
import { GUEST_WORK_PRESERVED } from '@/lib/guest-cta-copy';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import {
  useNavigationStore,
  type ShareInstallOrigin,
} from '@/stores/navigationStore';

const CLOUD_ACCOUNT_NAME = `${brandText.appName} Cloud`;

/**
 * Desktop-only copy: the web page only links here (CAN-9526). The log-in
 * gate follows the Share dialog's (`DesktopShareResourceDialog`).
 */
const COPY = {
  title: 'Add a shared Bot',
  // The skeleton's status label, announced while the share is read.
  loading: 'Loading the shared Bot',
  loadFailed: 'Couldn’t load this Bot. Try again.',
  tryAgain: 'Try again',
  close: 'Close',
  add: 'Add Bot',
  adding: 'Adding…',
  addAnotherCopy: 'Add another copy',
  // Rule S (CAN-9527): an earlier Add left a Bot unfinished; every Add
  // finishes that Bot and makes no new one, so only finishing is offered.
  finishAdding: 'Finish adding',
  finishEarlierFirst: 'Finish adding your earlier copy first.',
  earlierFinished: 'Your earlier copy is finished. No new copy was added.',
  openExisting: 'Open it',
  alreadyAdded: 'You already have this Bot.',
  // Rule A: the Bots list's own words for where an archived Bot comes back.
  alreadyArchived:
    'You already have this Bot, but it’s archived. Unarchive it in the Bots list to use it.',
  // Rule M (CAN-9527): Add neither matches nor sets up the shared plugins;
  // matching and install are CAN-9774.
  pluginGuidance:
    'Adding this Bot doesn’t set these up. It works without them. To use them, install them from Plugins or Skills, then pick them in Bot settings › Plugins.',
  labsOff:
    'Bots is a Labs feature. Turn it on in Settings, then open this link again.',
  openLabs: 'Open Labs settings',
  changed: 'This Bot changed since you opened it. Review the new version.',
  accountChanged:
    'Your account changed. Review this Bot again before adding it.',
  builtIn: 'Built in',
  loginRequired: 'Log in to add shared Bots.',
  guestLoginRequired: `Create an account to add shared Bots. ${GUEST_WORK_PRESERVED}`,
  logIn: 'Log in',
  loginGateTitle: 'Log in to add',
  loginGateSubtitle: `Log in to ${CLOUD_ACCOUNT_NAME} to add shared Bots and unlock more.`,
  loginGateToast: "You're all set. You can now add this Bot.",
} as const;

type Phase =
  | { readonly kind: 'loading' }
  /** A Team or Organization share, opened by a guest or signed out. */
  | { readonly kind: 'login' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'ready'; readonly inspection: BotShareImportInspection };

function sourceOf(link: DeepLinkShareOpenEvent): SharedBotSource {
  // S4's page links a Team or Organization share by its shared Bot id.
  return link.audience === 'TEAM' || link.audience === 'ORGANIZATION'
    ? { kind: 'shared', sharedBotId: link.externalId }
    : { kind: 'public', externalId: link.externalId };
}

/**
 * Plain sample data for the measured loading skeleton: the preview's own
 * layout with a short name, description and instructions. Nothing in it is
 * shown or sent.
 */
const SAMPLE_DOCUMENT: SharedBotDocument = {
  version: SHARED_BOT_DOCUMENT_VERSION,
  id: 'sample',
  name: 'Shared Bot',
  description: 'A short description of what this Bot does.',
  glyph: { kind: 'default' },
  instructions: 'Instructions the Bot follows in every chat.',
  plugins: [],
  routines: [],
};

/** Where a shared plugin comes from, so the person can find it. */
function pluginSource(ref: ShareablePluginRef): string {
  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  return source.type === 'github' ? `github.com/${source.repo}` : COPY.builtIn;
}

function phaseOf(response: BotShareInspectImportResponse): Phase {
  if (response.status === 'refused')
    return response.reason === 'login_required'
      ? { kind: 'login' }
      : { kind: 'refused', message: response.message };
  return { kind: 'ready', inspection: response };
}

interface InstallSharedBotModalProps {
  readonly link: DeepLinkShareOpenEvent;
  readonly origin: ShareInstallOrigin;
  readonly onClose: () => void;
}

/**
 * The install review for a shared Bot (CAN-9527): the shared preview with
 * the plugins it uses, as shared, then one Add. Add sets none of them up
 * (Rule M). Add carries the content hash of the version shown, so a newer
 * version replaces the preview and needs another click. Main does the adding (`bots:share:import`); this
 * shell only shows its phases.
 */
export function InstallSharedBotModal({
  link,
  origin,
  onClose,
}: InstallSharedBotModalProps): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Rule I: each read and Add belongs to one generation; a later read (an
  // account change, Log in, Try again) makes every earlier reply stale.
  const generation = useRef(0);
  const source = sourceOf(link);
  const sourceKind = source.kind;
  const sourceId =
    source.kind === 'public' ? source.externalId : source.sharedBotId;

  const load = useCallback(
    (notice: string | null = null): void => {
      generation.current += 1;
      const current = generation.current;
      // The previous account's preview never stays on screen.
      setPhase({ kind: 'loading' });
      setMessage(notice);
      const request: SharedBotSource =
        sourceKind === 'public'
          ? { kind: 'public', externalId: sourceId }
          : { kind: 'shared', sharedBotId: sourceId };
      window.api.bots.shareInspectImport({ source: request }).then(
        (response) => {
          if (generation.current === current) setPhase(phaseOf(response));
        },
        (error: unknown) => {
          reportClientAppError(error);
          if (generation.current === current)
            setPhase({ kind: 'refused', message: COPY.loadFailed });
        },
      );
    },
    [sourceKind, sourceId],
  );
  const reload = useCallback((): void => load(), [load]);

  useEffect(reload, [reload]);

  // Logging in, or out, elsewhere re-reads the share and its gate: in this
  // window, or in main (a key save or the shared browser sign-in).
  useEffect(() => {
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    const unsubscribeMain = subscribeMainProcessAccountChanges(reload);
    return (): void => {
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
      unsubscribeMain();
    };
  }, [reload]);

  // Rule R: an unmounted modal owns no request; a late reply is dropped.
  useEffect(
    () => (): void => {
      generation.current += 1;
    },
    [],
  );

  const isGuest = useIsGuestCredential();
  const requestConnect = useCloudConnectGateStore((s) => s.requestConnect);
  const logIn = (): void => {
    void (async (): Promise<void> => {
      // A saved credential the cloud rejected (a 401 on the Team or
      // Organization read) still reads as signed in, so the connect gate
      // would only retry it. Check it again first: a rejected one logs in
      // again the way the session-expired banner does, and the account
      // change that follows reads the share again.
      const checked = await refreshCanopyCloudAccountData();
      const expiry =
        checked.status === 'refreshed'
          ? sessionExpiryOf(checked.account)
          : 'none';
      if (expiry === 'hosted') {
        startHostedSettingsSignIn();
        return;
      }
      if (expiry === 'manual') {
        onClose();
        openCloudAccountSettings();
        return;
      }
      requestConnect(
        {
          title: COPY.loginGateTitle,
          subtitle: COPY.loginGateSubtitle,
          toastMessage: COPY.loginGateToast,
          guestBenefits: true,
        },
        reload,
      );
    })();
  };

  const add = async (
    inspection: BotShareImportInspection,
    addAnotherCopy: boolean,
  ): Promise<void> => {
    // Rule R: while Add runs, a newer share link waits (the shared busy
    // gate), so this modal is not replaced halfway.
    const navigation = useNavigationStore.getState();
    if (importing || navigation.shareInstallBusy) return;
    navigation.setShareInstallBusy(true);
    let gateRaised = true;
    // Lowers the gate once; true when no newer link arrived meanwhile.
    const settleGate = (): boolean => {
      const state = useNavigationStore.getState();
      const noNewerLink = state.heldShareInstall === undefined;
      if (gateRaised) {
        gateRaised = false;
        state.setShareInstallBusy(false);
      }
      return noNewerLink;
    };
    const current = generation.current;
    setImporting(true);
    setMessage(null);
    try {
      const result = await window.api.bots.shareImport({
        source,
        expectedContentHash: inspection.contentHash,
        addAnotherCopy,
        // Rule T: one create key per click, used only by a fresh create.
        // Rule S: while an Add is unfinished, main finishes that Bot under
        // its pending import's own key, whatever this click asked for.
        idempotencyKey: crypto.randomUUID(),
        // Rule O: main counts the install, as the account the Add started
        // as; only an Add from a share link counts.
        ...(origin === 'deep-link'
          ? {
              linkAudience:
                link.audience === 'TEAM' || link.audience === 'ORGANIZATION'
                  ? link.audience
                  : 'PUBLIC',
            }
          : {}),
      });
      // Rule R: a link that arrived during Add opens in place of this one.
      // That link, a read started since (account change, Log in) or an
      // unmount owns the screen now, so this reply navigates nowhere.
      const noNewerLink = settleGate();
      if (!noNewerLink || generation.current !== current) return;
      if (result.status === 'changed') {
        setPhase({ kind: 'ready', inspection: result });
        setMessage(COPY.changed);
        return;
      }
      if (result.status === 'refused') {
        // Rule I: drop the scoped preview and read the share again.
        if (result.reason === 'login_required') {
          load();
          return;
        }
        if (result.reason === 'account_changed') {
          load(COPY.accountChanged);
          return;
        }
        // Bots was turned off: the review shows Open Labs settings instead
        // of Add.
        if (result.reason === 'experiment_off') {
          load();
          return;
        }
        // Rule A: the copy was archived since the review; show it now.
        if (result.reason === 'archived_copy') {
          load(result.message);
          return;
        }
        // This account can't see the share: its document leaves the screen.
        if (result.reason === 'not_found') {
          setPhase({ kind: 'refused', message: result.message });
          return;
        }
        // Rule S: a failed Add may leave a Bot unfinished; the re-read
        // shows it, and offers only finishing it.
        if (result.reason === 'failed') {
          load(result.message);
          return;
        }
        setMessage(result.message);
        return;
      }
      // Rule S: "Add another copy" finished an earlier Add's Bot instead,
      // and made no new copy: the re-read offers the choices again.
      if (addAnotherCopy && result.finishedEarlierAdd) {
        load(COPY.earlierFinished);
        return;
      }
      onClose();
      useAppAdvisorStore.getState().openBot(result.botId, { docked: true });
    } catch (error) {
      reportClientAppError(error);
      if (generation.current === current) setMessage(COPY.loadFailed);
    } finally {
      // Every path lowers the gate; a link held meanwhile opens now.
      settleGate();
      setImporting(false);
    }
  };

  const openExisting = (botId: string): void => {
    onClose();
    useAppAdvisorStore.getState().openBot(botId, { docked: true });
  };

  const openLabs = (): void => {
    onClose();
    useNavigationStore.getState().openSettings('experiments');
  };

  const loginGate = (
    <>
      <p
        className="text-s fg-secondary"
        data-testid="install-shared-bot-login-required"
      >
        {isGuest ? COPY.guestLoginRequired : COPY.loginRequired}
      </p>
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="primary"
          data-testid="install-shared-bot-login"
          onClick={logIn}
        >
          {COPY.logIn}
        </Button>
      </div>
    </>
  );

  const renderReady = (inspection: BotShareImportInspection): JSX.Element => {
    // Rule S: an unfinished earlier Add offers only finishing it. Rule A:
    // only archived copies: no plain Add, only another copy.
    const choice = sharedBotAddChoice(inspection);
    const preview = (
      <SharedBotPreview
        document={inspection.document}
        authorUsername={inspection.authorUsername}
        variant="install"
      />
    );
    // Labs first: turning Bots on is the person's next step either way.
    if (inspection.botsEnabled && !inspection.signedIn)
      return (
        <>
          {preview}
          {loginGate}
        </>
      );
    const actions = !inspection.botsEnabled ? (
      <Button
        type="button"
        variant="primary"
        data-testid="install-shared-bot-open-labs"
        onClick={openLabs}
      >
        {COPY.openLabs}
      </Button>
    ) : choice.kind === 'finish' ? (
      <Button
        type="button"
        variant="primary"
        data-testid="install-shared-bot-finish"
        disabled={importing}
        loading={importing}
        loadingLabel={COPY.adding}
        onClick={() => void add(inspection, false)}
      >
        {COPY.finishAdding}
      </Button>
    ) : choice.kind === 'copy_only' ? (
      <Button
        type="button"
        variant="primary"
        data-testid="install-shared-bot-add-copy"
        disabled={importing}
        loading={importing}
        loadingLabel={COPY.adding}
        onClick={() => void add(inspection, true)}
      >
        {COPY.addAnotherCopy}
      </Button>
    ) : choice.kind === 'open_or_copy' ? (
      <>
        <Button
          type="button"
          variant="primary"
          data-testid="install-shared-bot-open-existing"
          disabled={importing}
          onClick={() => openExisting(choice.botId)}
        >
          {COPY.openExisting}
        </Button>
        <Button
          type="button"
          variant="secondary"
          data-testid="install-shared-bot-add-copy"
          disabled={importing}
          loading={importing}
          loadingLabel={COPY.adding}
          onClick={() => void add(inspection, true)}
        >
          {COPY.addAnotherCopy}
        </Button>
      </>
    ) : (
      <Button
        type="button"
        variant="primary"
        data-testid="install-shared-bot-add"
        disabled={importing}
        loading={importing}
        loadingLabel={COPY.adding}
        onClick={() => void add(inspection, false)}
      >
        {COPY.add}
      </Button>
    );
    return (
      <>
        {preview}
        {!inspection.botsEnabled ? (
          <p
            className="text-s fg-secondary"
            data-testid="install-shared-bot-labs-off"
          >
            {COPY.labsOff}
          </p>
        ) : (
          <>
            {choice.kind === 'finish' ? (
              <p
                className="text-s fg-secondary"
                data-testid="install-shared-bot-finish-first"
              >
                {COPY.finishEarlierFirst}
              </p>
            ) : (
              (choice.kind === 'open_or_copy' ||
                choice.kind === 'copy_only') && (
                <p
                  className="text-s fg-secondary"
                  data-testid="install-shared-bot-already"
                >
                  {choice.kind === 'copy_only'
                    ? COPY.alreadyArchived
                    : COPY.alreadyAdded}
                </p>
              )
            )}
            {inspection.document.plugins.length > 0 && (
              <>
                <ul
                  className="flex flex-col gap-1 text-s"
                  data-testid="install-shared-bot-plugins"
                >
                  {inspection.document.plugins.map((ref) => (
                    // A shared Bot's plugin names and the publisher's
                    // source repository: the whole row is blocked in replay.
                    <li
                      key={getShareablePluginRefKey(ref)}
                      className={`${REPLAY_BLOCK_CLASS} flex min-w-0 items-baseline gap-2`}
                      data-testid="install-shared-bot-plugin"
                    >
                      <span className="truncate fg-primary">
                        {ref.type === 'skill'
                          ? ref.skill_name
                          : ref.plugin_name}
                      </span>
                      <span className="text-xs fg-tertiary">
                        {ref.type === 'skill'
                          ? SHARED_BOT_PREVIEW_COPY.needKind.skill
                          : SHARED_BOT_PREVIEW_COPY.needKind.plugin}
                      </span>
                      <span
                        className="truncate text-xs fg-tertiary"
                        data-testid="install-shared-bot-plugin-source"
                      >
                        {pluginSource(ref)}
                      </span>
                    </li>
                  ))}
                </ul>
                <p
                  className="text-s fg-secondary"
                  data-testid="install-shared-bot-plugin-guidance"
                >
                  {COPY.pluginGuidance}
                </p>
              </>
            )}
          </>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          {actions}
        </div>
      </>
    );
  };

  return (
    <DialogModal
      title={COPY.title}
      titleId="install-shared-bot-title"
      maxWidth="md"
      onClose={importing ? (): void => undefined : onClose}
      closeOnBackdrop={!importing}
      closeOnEscape={!importing}
      closeButtonDisabled={importing}
      dataTestId="install-shared-bot-modal"
      trapFocus
    >
      <div className="flex min-w-0 flex-col gap-3">
        {phase.kind === 'loading' && (
          <DelayedLoadingPlaceholder>
            <Skeleton
              loading
              label={COPY.loading}
              testId="install-shared-bot-loading"
            >
              <SharedBotPreview
                document={SAMPLE_DOCUMENT}
                authorUsername="sharer"
                variant="install"
              />
            </Skeleton>
          </DelayedLoadingPlaceholder>
        )}
        {phase.kind === 'refused' && (
          <>
            <p
              className="text-s fg-secondary"
              data-testid="install-shared-bot-refused"
            >
              {phase.message}
            </p>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button type="button" variant="secondary" onClick={onClose}>
                {COPY.close}
              </Button>
              <Button type="button" variant="primary" onClick={reload}>
                {COPY.tryAgain}
              </Button>
            </div>
          </>
        )}
        {phase.kind === 'login' && loginGate}
        {phase.kind === 'ready' && renderReady(phase.inspection)}
        <div role="status" className="contents">
          {message !== null && (
            <p
              className="text-s fg-secondary"
              data-testid="install-shared-bot-message"
            >
              {message}
            </p>
          )}
        </div>
      </div>
    </DialogModal>
  );
}
