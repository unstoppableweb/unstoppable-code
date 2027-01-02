import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  sharedBotAddChoice,
  type BotShareImportInspection,
  type SharedBotPluginOutcome,
  type BotShareInspectImportResponse,
  type SharedBotSource,
} from '@canopy/desktop-shared/lib/bot-share';
import type { DeepLinkShareOpenEvent } from '@canopy/desktop-shared/types';
import type { BotId } from '@canopy/protocol/chat-targets';
import { getShareablePluginRefKey } from '@canopy/protocol/plugins';
import {
  isSharedWorkflowRoutine,
  SHARED_BOT_DOCUMENT_VERSION,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import {
  namesGitHubRepository,
  SHARED_BOT_PREVIEW_COPY,
  SharedBotPluginList,
  sharedPluginName,
  SharedBotPreview,
  SharedBotTurnOnRoutines,
  SUGGESTED_BOT_COPY,
} from '@canopy/ui-app/bots';
import {
  Button,
  ChoiceField,
  DelayedLoadingPlaceholder,
  DialogModal,
  FieldError,
  Skeleton,
} from '@canopy/ui-shared/components';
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
import { addToast } from '@/stores/toastStore';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import {
  useNavigationStore,
  type ShareInstallOrigin,
} from '@/stores/navigationStore';

const CLOUD_ACCOUNT_NAME = `${brandText.appName} Cloud`;

const COPY = {
  title: 'Add a shared Bot',
  loading: 'Loading the shared Bot',
  loadFailed: 'Couldn’t load this Bot. Try again.',
  tryAgain: 'Try again',
  close: 'Close',
  add: 'Add Bot',
  adding: 'Adding…',
  addAnotherCopy: 'Add another copy',
  finishAdding: 'Finish adding',
  finishEarlierFirst: 'Finish adding your earlier copy first.',
  earlierFinished: 'Your earlier copy is finished. No new copy was added.',
  openExisting: 'Open it',
  installing: 'Installing plugins…',
  alreadyAdded: 'You already have this Bot.',
  alreadyArchived:
    'You already have this Bot, but it’s archived. Unarchive it in the Bots list to use it.',
  pluginGuidance:
    'Adding this Bot doesn’t set these up. It works without them. To use them, install them from Plugins or Skills, then pick them in Bot settings › Plugins.',
  pluginsPresent: 'These are on this computer. The Bot uses them.',
  pluginMissing: 'Not on this computer',
  pluginUninstallable: 'Can’t be installed automatically',
  pluginsUninstallable:
    'The Bot works without the plugins that can’t be installed automatically. To use them, look for them in Plugins or Skills.',
  installMissing: 'Install missing plugins',
  installMissingOn:
    'Adds the plugins and skills marked as not on this computer, from the sources shown. A plugin’s source is also added to Plugins.',
  installMissingAgain:
    'Tries again to install them, in case their marketplace changed.',
  installMissingOff:
    'Adds none of them. The Bot works without them. You can install them later from Plugins or Skills.',
  pluginsChanged:
    'The plugins missing on this computer changed. Review them, then add the Bot again.',
  labsOff: "Bots aren't available on this computer.",
  changed: 'This Bot changed since you opened it. Review the new version.',
  accountChanged:
    'Your account changed. Review this Bot again before adding it.',
  loginRequired: 'Log in to add shared Bots.',
  guestLoginRequired: `Create an account to add shared Bots. ${GUEST_WORK_PRESERVED}`,
  logIn: 'Log in',
  loginGateTitle: 'Log in to add',
  loginGateSubtitle: `Log in to ${CLOUD_ACCOUNT_NAME} to add shared Bots and unlock more.`,
  loginGateToast: "You're all set. You can now add this Bot.",
} as const;

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'login' }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'ready'; readonly inspection: BotShareImportInspection };

function sourceOf(link: DeepLinkShareOpenEvent): SharedBotSource {
  return link.audience === 'TEAM' || link.audience === 'ORGANIZATION'
    ? { kind: 'shared', sharedBotId: link.externalId }
    : { kind: 'public', externalId: link.externalId };
}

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

function offersInstall(inspection: BotShareImportInspection): boolean {
  return inspection.document.plugins.some(
    (ref) =>
      namesGitHubRepository(ref) &&
      inspection.missingRefs?.includes(getShareablePluginRefKey(ref)),
  );
}

function failedPluginNames(
  inspection: BotShareImportInspection,
  outcomes: readonly SharedBotPluginOutcome[],
): { readonly names: string[]; readonly reviewedUnavailable: string[] } {
  const failed = new Map(
    outcomes.flatMap((entry) =>
      entry.outcome === 'failed' ? [[entry.key, entry.reason] as const] : [],
    ),
  );
  const names: string[] = [];
  const reviewedUnavailable: string[] = [];
  for (const ref of inspection.document.plugins) {
    const reason = failed.get(getShareablePluginRefKey(ref));
    if (reason === undefined) continue;
    names.push(sharedPluginName(ref));
    if (reason === 'revision_unavailable')
      reviewedUnavailable.push(sharedPluginName(ref));
  }
  return { names, reviewedUnavailable };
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
  readonly onHideSuggestion?: () => Promise<boolean>;
}

export function InstallSharedBotModal({
  link,
  origin,
  onClose,
  onHideSuggestion,
}: InstallSharedBotModalProps): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [importing, setImporting] = useState(false);
  const [opening, setOpening] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [turnOnRoutines, setTurnOnRoutines] = useState(true);
  const [installMissing, setInstallMissing] = useState(true);
  const [hiding, setHiding] = useState(false);
  const [hideFailed, setHideFailed] = useState(false);
  const hidingNow = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const generation = useRef(0);
  const source = sourceOf(link);
  const sourceKind = source.kind;
  const sourceId =
    source.kind === 'public' ? source.externalId : source.sharedBotId;

  const load = useCallback(
    (notice: string | null = null): void => {
      generation.current += 1;
      const current = generation.current;
      setPhase({ kind: 'loading' });
      setMessage(notice);
      setHideFailed(false);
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

  useEffect(() => {
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    const unsubscribeMain = subscribeMainProcessAccountChanges(reload);
    return (): void => {
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
      unsubscribeMain();
    };
  }, [reload]);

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
    openBotId?: BotId,
  ): Promise<void> => {
    const navigation = useNavigationStore.getState();
    if (importing || hidingNow.current || navigation.shareInstallBusy) return;
    navigation.setShareInstallBusy(true);
    let gateRaised = true;
    const settleGate = (): boolean => {
      const state = useNavigationStore.getState();
      const noNewerLink = state.heldShareInstall === undefined;
      if (gateRaised) {
        gateRaised = false;
        state.setShareInstallBusy(false);
      }
      return noNewerLink;
    };
    const chatRoutineIds = inspection.document.routines.flatMap((routine) =>
      isSharedWorkflowRoutine(routine) ? [] : [routine.id],
    );
    const current = generation.current;
    setImporting(true);
    setOpening(openBotId !== undefined);
    setMessage(null);
    try {
      const result = await window.api.bots.shareImport({
        source,
        expectedContentHash: inspection.contentHash,
        addAnotherCopy,
        idempotencyKey: crypto.randomUUID(),
        reviewerDigest: inspection.reviewerDigest,
        ...(turnOnRoutines && chatRoutineIds.length > 0
          ? {
              routinesConsent: {
                contentHash: inspection.contentHash,
                routineIds: chatRoutineIds,
              },
            }
          : {}),
        ...(origin === 'deep-link'
          ? {
              linkAudience:
                link.audience === 'TEAM' || link.audience === 'ORGANIZATION'
                  ? link.audience
                  : 'PUBLIC',
            }
          : {}),
        ...(inspection.missingRefs !== null
          ? {
              installMissing: {
                reviewedMissingRefs: inspection.missingRefs,
                install: installMissing && offersInstall(inspection),
              },
            }
          : {}),
        ...(openBotId !== undefined ? { openBotId } : {}),
      });
      const noNewerLink = settleGate();
      if (!noNewerLink || generation.current !== current) return;
      if (result.status === 'changed' || result.status === 'plugins_changed') {
        setPhase({ kind: 'ready', inspection: result });
        setMessage(
          result.status === 'changed' ? COPY.changed : COPY.pluginsChanged,
        );
        return;
      }
      if (result.status === 'refused') {
        if (result.reason === 'login_required') {
          load();
          return;
        }
        if (result.reason === 'account_changed') {
          load(COPY.accountChanged);
          return;
        }
        if (result.reason === 'experiment_off') {
          load();
          return;
        }
        if (result.reason === 'archived_copy') {
          load(result.message);
          return;
        }
        if (result.reason === 'not_found') {
          setPhase({ kind: 'refused', message: result.message });
          return;
        }
        if (result.reason === 'failed') {
          load(result.message);
          return;
        }
        setMessage(result.message);
        return;
      }
      const notInstalled = failedPluginNames(inspection, result.pluginOutcomes);
      if (notInstalled.names.length > 0)
        addToast(
          SHARED_BOT_PREVIEW_COPY.notInstalled(
            notInstalled.names,
            notInstalled.reviewedUnavailable,
          ),
          'warning',
          undefined,
          {
            forceInApp: true,
            suppressOsNotification: true,
            blockMessageFromReplay: true,
          },
        );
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
      settleGate();
      setImporting(false);
      setOpening(false);
    }
  };

  const openExisting = (
    inspection: BotShareImportInspection,
    botId: BotId,
  ): void => {
    if (hidingNow.current) return;
    if (installMissing && offersInstall(inspection)) {
      void add(inspection, false, botId);
      return;
    }
    onClose();
    useAppAdvisorStore.getState().openBot(botId, { docked: true });
  };

  const hideSuggestion = async (
    hideBound: () => Promise<boolean>,
  ): Promise<void> => {
    if (
      importing ||
      hidingNow.current ||
      useNavigationStore.getState().shareInstallBusy
    )
      return;
    hidingNow.current = true;
    setHiding(true);
    setHideFailed(false);
    const hidden = await hideBound().catch((error: unknown) => {
      reportClientAppError(error);
      return false;
    });
    hidingNow.current = false;
    if (hidden) {
      if (!useNavigationStore.getState().shareInstallBusy) onClose();
      return;
    }
    if (!mounted.current) return;
    setHiding(false);
    setHideFailed(true);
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
    const choice = sharedBotAddChoice(inspection);
    const preview = (
      <SharedBotPreview
        document={inspection.document}
        authorUsername={inspection.authorUsername}
        variant="install"
      />
    );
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
        variant="secondary"
        data-testid="install-shared-bot-close"
        onClick={onClose}
      >
        {COPY.close}
      </Button>
    ) : choice.kind === 'finish' ? (
      <Button
        type="button"
        variant="primary"
        data-testid="install-shared-bot-finish"
        disabled={importing || hiding}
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
        disabled={importing || hiding}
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
          disabled={importing || hiding}
          loading={opening}
          loadingLabel={COPY.installing}
          onClick={() => openExisting(inspection, choice.botId)}
        >
          {COPY.openExisting}
        </Button>
        <Button
          type="button"
          variant="secondary"
          data-testid="install-shared-bot-add-copy"
          disabled={importing || hiding}
          loading={importing && !opening}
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
        disabled={importing || hiding}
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
                <SharedBotPluginList
                  plugins={inspection.document.plugins}
                  dataTestId="install-shared-bot-plugins"
                  rowTestId="install-shared-bot-plugin"
                  markOf={(key): string | undefined =>
                    inspection.uninstallableRefs.includes(key)
                      ? COPY.pluginUninstallable
                      : inspection.missingRefs?.includes(key)
                        ? COPY.pluginMissing
                        : undefined
                  }
                />
                {inspection.uninstallableRefs.length > 0 && (
                  <p
                    className="text-s fg-secondary"
                    data-testid="install-shared-bot-plugins-uninstallable"
                  >
                    {COPY.pluginsUninstallable}
                  </p>
                )}
                {inspection.missingRefs === null ? (
                  <p
                    className="text-s fg-secondary"
                    data-testid="install-shared-bot-plugin-guidance"
                  >
                    {COPY.pluginGuidance}
                  </p>
                ) : inspection.missingRefs.length === 0 ? (
                  <p
                    className="text-s fg-secondary"
                    data-testid="install-shared-bot-plugins-present"
                  >
                    {COPY.pluginsPresent}
                  </p>
                ) : offersInstall(inspection) ? (
                  <ChoiceField
                    checked={installMissing}
                    disabled={importing}
                    onChange={(event): void =>
                      setInstallMissing(event.currentTarget.checked)
                    }
                    data-testid="install-shared-bot-install-missing"
                    label={COPY.installMissing}
                    description={
                      !installMissing
                        ? COPY.installMissingOff
                        : inspection.missingRefs.every((key) =>
                              inspection.uninstallableRefs.includes(key),
                            )
                          ? COPY.installMissingAgain
                          : COPY.installMissingOn
                    }
                  />
                ) : null}
              </>
            )}
            <SharedBotTurnOnRoutines
              routines={inspection.document.routines}
              checked={turnOnRoutines}
              onCheckedChange={setTurnOnRoutines}
              disabled={importing}
            />
          </>
        )}
        {hideFailed && (
          <FieldError
            id="install-shared-bot-hide-failed"
            announce
            data-testid="install-shared-bot-hide-failed"
          >
            {SUGGESTED_BOT_COPY.hideFailed}
          </FieldError>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          {inspection.botsEnabled && onHideSuggestion !== undefined && (
            <Button
              type="button"
              variant="secondary"
              data-testid="install-shared-bot-hide-suggestion"
              className="mr-auto"
              disabled={importing || hiding}
              loading={hiding}
              loadingLabel={SUGGESTED_BOT_COPY.hiding}
              onClick={() => void hideSuggestion(onHideSuggestion)}
            >
              {SUGGESTED_BOT_COPY.hideSuggestion}
            </Button>
          )}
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
