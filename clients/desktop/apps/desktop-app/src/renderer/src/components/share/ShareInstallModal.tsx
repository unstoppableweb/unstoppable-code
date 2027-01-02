import { flushSync } from 'react-dom';
import { requestAutomationProjectCreation } from '@/stores/automationInstallContinuationStore';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  SHARED_WORKSPACE_TEMPLATE_CREATE_DESTINATION,
  type DeepLinkShareOpenEvent,
  type PublicShareSnapshot,
} from '@canopy/desktop-shared/types';
import {
  SHARE_ATTRIBUTION_SEPARATOR,
  SHARE_ATTRIBUTION_SHARER_PREFIX,
  SHARE_INSTALL_TURNING_ON_LABEL,
  shareInstallActionLabel,
  shareInstallDefaultDescription,
  shareInstallEntityNoun,
  shareInstallPlaceholderTitle,
  shareInstallPluginAlreadyAvailableStatus,
  shareInstallPluginAlreadyAvailableStatusParts,
  shareInstallPluginEffectParts,
  shareInstallPluginInstalledStatus,
  shareInstallPluginInstalledStatusParts,
  shareInstallProjectEffectParts,
  shareInstallProjectInstalledStatusParts,
  shareInstallSkillEffectParts,
  shareInstallTypeLabel,
  isShareInstallEntity,
  SHARE_UPDATE_REQUIRED_TITLE,
  type ShareAttributionPart,
  type ShareInstallCopyPart,
  type ShareInstallEntity,
  type ShareInstallProjectDestination,
} from '@canopy/ui-app/sharing/share-install-copy';
import { useResourceContext } from '@canopy/ui-app/capability';
import { ConfirmDialog } from '@canopy/ui-shared/primitives/ConfirmDialog';
import { InstalledShareMenu } from '@canopy/ui-shared/components/InstalledShareMenu';
import {
  ShareInstallDialog,
  type ShareInstallDialogPrimary,
} from '@canopy/ui-shared/components/ShareInstallDialog';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';
import { LoadingRegion } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useNavigationStore,
  type PendingShareInstall,
  type ShareInstallOrigin,
} from '@/stores/navigationStore';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { toInstallWorkspaceOptions } from '@/lib/installWorkspaceOptions';
import { parseSkillSource } from '@/lib/skillFrontmatter';
import {
  InstallSharedAutomationModal,
  type AutomationProjectCreationRequest,
  type InstallAutomationOutcome,
} from '@/components/automations/InstallSharedAutomationModal';
import {
  forgetClickedAgentRevision,
  isClickedAgentRevision,
  usePublicShareLanding,
  type PublicShareInstalledTarget,
  type PublicShareLanding,
  type PublicShareLandingOptions,
} from './usePublicShareLanding';
import {
  shareLandingErrorCopy,
  shareLandingRecovery,
  shareUpdateRequiredCopy,
  shareUpdateRequiredRecovery,
} from './shareLandingErrorCopy';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { useOnboardingActiveStore } from '@/components/onboarding/split-steps/onboardingActive';
import {
  scopedShareAttribution,
  skillShareInstallScope,
} from './shareInstallProvenance';
import {
  announceInstall,
  openInstallReveal,
  openInstalledResult,
} from './installReveal';
import {
  installRevealNotice,
  projectInstallDestination,
} from './installRevealNotice';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { workspaceOwnerContext } from '@/lib/automationContextScope';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  captureShareChatTarget,
  offerUseInChat,
  isShareChatTargetCurrent,
  notifyUseInChatFailure,
  watchShareChatTarget,
  type ShareChatTarget,
} from './shareChatTarget';
import {
  capturePluginChatTarget,
  isPluginChatTargetCurrent,
  notifyTurnOnInChatFailure,
  offerTurnOnInChat,
  pluginChatTabTitle,
  pluginChatTargetTitle,
  returnToPluginChat,
  watchPluginChatTarget,
} from './pluginChatTarget';
import { renderTurnOnInChatLabel } from './TurnOnInChatLabel';
import { useChatStore } from '@/stores/chatStore';
import { worktreeKey } from '@/stores/chat/utils';
import { InstallSharedBotModal } from '@/components/bots/share/InstallSharedBotModal';

interface ShareInstallModalProps {
  link: DeepLinkShareOpenEvent;
  origin: ShareInstallOrigin;
  skillTarget?: PublicShareLandingOptions['skillTarget'];
  onClose: () => void;
}

function shareInstallDescription(
  snapshot: PublicShareSnapshot,
): string | undefined {
  switch (snapshot.entity) {
    case 'agent':
      return undefined;
    case 'bot':
      return snapshot.bot.description ?? undefined;
    case 'skill': {
      if (snapshot.description) {
        return markdownDescriptionToPlainText(snapshot.description);
      }
      const listed = parseSkillSource(snapshot.rawSkill).frontmatter
        ?.description;
      return typeof listed === 'string'
        ? markdownDescriptionToPlainText(listed)
        : undefined;
    }
    case 'automation':
      return markdownDescriptionToPlainText(snapshot.automation.description);
    case 'workspace':
      return markdownDescriptionToPlainText(snapshot.template.description);
    case 'collection':
      return markdownDescriptionToPlainText(snapshot.collection.description);
    default:
      return markdownDescriptionToPlainText(snapshot.description);
  }
}

function snapshotName(
  snapshot: PublicShareSnapshot | null,
): string | undefined {
  if (!snapshot) return undefined;
  switch (snapshot.entity) {
    case 'automation':
      return snapshot.automation.name;
    case 'agent':
      return snapshot.agent.name;
    case 'bot':
      return snapshot.bot.name;
    case 'workspace':
      return snapshot.template.name;
    case 'collection':
      return snapshot.collection.name;
    default:
      return snapshot.name;
  }
}

function installedStatus(
  installed: PublicShareInstalledTarget,
  installStatus: string,
  marketplaceOrigin: string | null,
  projectDestination: ShareInstallProjectDestination,
): JSX.Element | string {
  if (installed.entity === 'plugin' && marketplaceOrigin !== null) {
    if (installStatus === '') {
      return renderCopyParts(
        shareInstallPluginAlreadyAvailableStatusParts(marketplaceOrigin, {
          installAttempted: false,
        }),
      );
    }
    if (
      installStatus === shareInstallPluginInstalledStatus(marketplaceOrigin)
    ) {
      return renderCopyParts(
        shareInstallPluginInstalledStatusParts(marketplaceOrigin),
      );
    }
    const nothingInstalled = { installAttempted: true };
    if (
      installStatus ===
      shareInstallPluginAlreadyAvailableStatus(
        marketplaceOrigin,
        nothingInstalled,
      )
    ) {
      return renderCopyParts(
        shareInstallPluginAlreadyAvailableStatusParts(
          marketplaceOrigin,
          nothingInstalled,
        ),
      );
    }
  }
  if (installStatus !== '') return installStatus;
  if (installed.entity === 'workspace') {
    return renderCopyParts(
      shareInstallProjectInstalledStatusParts(projectDestination),
    );
  }
  if (
    (installed.entity === 'automation' || installed.entity === 'pipeline') &&
    installed.updateAvailable === true
  ) {
    return 'Installed. An update is available.';
  }
  if (installed.entity === 'skill') {
    return (
      <>
        Installed as “
        <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
          {installed.skillName}
        </span>
        ”.{installed.updateAvailable === true && ' An update is available.'}
      </>
    );
  }
  return 'Installed.';
}

function offersUninstall(installed: PublicShareInstalledTarget): boolean {
  return (
    installed.entity !== 'plugin' &&
    installed.entity !== 'workspace' &&
    installed.entity !== 'collection'
  );
}

function renderCopyParts(parts: readonly ShareInstallCopyPart[]): JSX.Element {
  return (
    <>
      {parts.map((part, index) =>
        part.kind === 'name' ? (
          <span key={index} className={POSTHOG_REPLAY_BLOCK_CLASS}>
            {part.text}
          </span>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

function renderShareAttribution(
  parts: readonly ShareAttributionPart[],
): JSX.Element | undefined {
  if (parts.length === 0) return undefined;
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={part.kind}>
          {index > 0 && SHARE_ATTRIBUTION_SEPARATOR}
          {part.kind === 'sharer' ? (
            <>
              {SHARE_ATTRIBUTION_SHARER_PREFIX}
              <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{part.name}</span>
            </>
          ) : part.kind === 'owner' ? (
            <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{part.name}</span>
          ) : (
            <>
              {part.label}
              {part.name && (
                <>
                  :{' '}
                  <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
                    {part.name}
                  </span>
                </>
              )}
            </>
          )}
        </Fragment>
      ))}
    </>
  );
}

function isSameShareLink(
  a: DeepLinkShareOpenEvent,
  b: DeepLinkShareOpenEvent,
): boolean {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)]));
  return keys.every((key) => Reflect.get(a, key) === Reflect.get(b, key));
}

function navigationContextKey(): string {
  const navigation = useNavigationStore.getState();
  const { selectedWorktree, worktreeChats } = useChatStore.getState();
  const worktree =
    selectedWorktree === null
      ? ''
      : `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`;
  return JSON.stringify([
    navigation.activePage,
    navigation.settingsOpen,
    navigation.remoteControlDialogOpen,
    worktree,
    worktreeChats[worktree]?.activeTabId ?? '',
  ]);
}

interface ShareChatTargets {
  skill: { target: ShareChatTarget | null; current: boolean };
  plugin: { target: ShareChatTarget | null; current: boolean; title: string };
  openedOverChat: boolean;
  isUnchanged: () => boolean;
}

function useShareChatTarget(): ShareChatTargets {
  const [opened] = useState(() => ({
    target: captureShareChatTarget(),
    pluginTarget: capturePluginChatTarget(),
    navigationKey: navigationContextKey(),
    overChat: useNavigationStore.getState().activePage === 'main',
  }));
  const unchanged = useRef(true);
  const mounted = useRef(true);
  const [current, setCurrent] = useState(opened.target !== null);
  const [pluginCurrent, setPluginCurrent] = useState(
    opened.pluginTarget !== null,
  );
  useEffect(() => {
    mounted.current = true;
    const invalidate = (): void => {
      unchanged.current = false;
      setCurrent(false);
    };
    const check = (): void => {
      if (navigationContextKey() !== opened.navigationKey) invalidate();
    };
    const stopTarget =
      opened.target === null
        ? (): void => undefined
        : watchShareChatTarget(opened.target, invalidate);
    const stopPluginTarget =
      opened.pluginTarget === null
        ? (): void => undefined
        : watchPluginChatTarget(opened.pluginTarget, (): void => {
            setPluginCurrent(false);
          });
    const stopChat = useChatStore.subscribe(check);
    const stopNavigation = useNavigationStore.subscribe(check);
    check();
    if (
      opened.pluginTarget !== null &&
      !isPluginChatTargetCurrent(opened.pluginTarget)
    ) {
      setPluginCurrent(false);
    }
    return (): void => {
      mounted.current = false;
      stopTarget();
      stopPluginTarget();
      stopChat();
      stopNavigation();
    };
  }, [opened]);
  const pluginTitle = useChatStore((state): string => {
    const target = opened.pluginTarget;
    if (target === null) return '';
    return pluginChatTabTitle(
      state.worktreeChats[worktreeKey(target)]?.tabs.find(
        (tab) => tab.id === target.tabId,
      ),
    );
  });
  const isUnchanged = useCallback(
    (): boolean => mounted.current && unchanged.current,
    [],
  );
  return {
    skill: { target: opened.target, current },
    plugin: {
      target: opened.pluginTarget,
      current: pluginCurrent,
      title: pluginTitle,
    },
    openedOverChat: opened.overChat,
    isUnchanged,
  };
}

function useStepAsideForAccount(): {
  steppedAside: boolean;
  stepAside: () => void;
} {
  const [requested, setRequested] = useState(false);
  const settingsOpen = useNavigationStore((s) => s.settingsOpen);
  const gateOpen = useCloudConnectGateStore((s) => s.pending !== null);
  const surfaceOpen = settingsOpen || gateOpen;
  const seenOpenRef = useRef(false);
  useEffect(() => {
    if (!requested) return;
    if (surfaceOpen) {
      seenOpenRef.current = true;
      return;
    }
    if (seenOpenRef.current) {
      seenOpenRef.current = false;
      setRequested(false);
    }
  }, [requested, surfaceOpen]);
  const stepAside = useCallback((): void => {
    seenOpenRef.current = false;
    setRequested(true);
  }, []);
  return { steppedAside: requested && surfaceOpen, stepAside };
}

function hasTryNow(entity: DeepLinkShareOpenEvent['entity']): boolean {
  return (
    isShareInstallEntity(entity) &&
    entity !== 'agent' &&
    entity !== 'workspace' &&
    entity !== 'collection'
  );
}

export function ShareInstallModal({
  link,
  origin,
  skillTarget,
  onClose,
}: ShareInstallModalProps): JSX.Element | null {
  const landing = usePublicShareLanding(link, {
    onAutoNavigate: onClose,
    reportHandoffEvents: origin === 'deep-link',
    ...(skillTarget ? { skillTarget } : {}),
  });
  const { snapshot, installReview } = landing;
  const { personalOrganizationId } = useResourceContext();
  const scopingContext = useSidebarScopingContext();
  const organizations = useWorkspaceContextStore(
    (state) => state.state.organizations,
  );
  const installedProjectId =
    landing.installed?.entity === 'workspace'
      ? landing.installed.projectId
      : null;
  const installedProject = useProjectsStore((state) =>
    installedProjectId === null
      ? undefined
      : state.projects.find((project) => project.id === installedProjectId),
  );
  const installedProjectDestination = projectInstallDestination(
    scopingContext !== undefined && installedProject !== undefined
      ? workspaceOwnerContext(installedProject)
      : null,
    organizations,
  );
  const { projectsInContext } = useAutomationScope();
  const installWorkspaces = useMemo(
    () => toInstallWorkspaceOptions(projectsInContext),
    [projectsInContext],
  );

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  const completedLinkRef = useRef<DeepLinkShareOpenEvent | null>(null);
  const currentReviewRef = useRef(installReview);
  currentReviewRef.current = installReview;
  const isCurrentLanding = useCallback(
    (): boolean =>
      mountedRef.current &&
      completedLinkRef.current !== link &&
      useNavigationStore.getState().pendingShareInstall?.link === link &&
      installReview !== null &&
      currentReviewRef.current === installReview,
    [link, installReview],
  );
  const { closeInstallReview, completeInstallReview } = landing;
  const handleInstallReviewClose = useCallback((): void => {
    if (!isCurrentLanding()) return;
    currentReviewRef.current = null;
    closeInstallReview();
    onClose();
  }, [closeInstallReview, isCurrentLanding, onClose]);
  const settleAndClose = useCallback((): void => {
    const navigation = useNavigationStore.getState();
    const held = navigation.heldShareInstall;
    navigation.setShareInstallBusy(false);
    if (held === undefined) onClose();
    else if (isSameShareLink(held.link, link))
      useNavigationStore.getState().consumeShareInstall();
  }, [link, onClose]);
  const handleInstallReviewDone = useCallback(
    (activityId?: string, outcome?: InstallAutomationOutcome): void => {
      if (!isCurrentLanding()) return;
      if (!activityId) {
        currentReviewRef.current = null;
        closeInstallReview();
        settleAndClose();
        return;
      }
      completedLinkRef.current = link;
      currentReviewRef.current = null;
      completeInstallReview(activityId);
      useNavigationStore.getState().openAutomationReveal({
        activityId,
        outcome:
          outcome ??
          (installReview?.staleActivity !== undefined
            ? 'updated'
            : 'installed'),
      });
      settleAndClose();
    },
    [
      closeInstallReview,
      completeInstallReview,
      installReview?.staleActivity,
      isCurrentLanding,
      link,
      settleAndClose,
    ],
  );
  const handleCreateProject = useCallback(
    (request: AutomationProjectCreationRequest): void => {
      onClose();
      const fallbackOutcome: InstallAutomationOutcome =
        request.staleActivities !== undefined &&
        request.staleActivities.length > 0
          ? 'updated'
          : 'installed';
      let completed = false;
      requestAutomationProjectCreation({
        ...request,
        onDone: (activityId, outcome): void => {
          if (completed || !activityId) return;
          completed = true;
          completeInstallReview(activityId);
          useNavigationStore.getState().openAutomationReveal({
            activityId,
            outcome: outcome ?? fallbackOutcome,
          });
        },
      });
    },
    [completeInstallReview, onClose],
  );

  const chat = useShareChatTarget();
  const [turningOn, setTurningOn] = useState(false);
  const { steppedAside, stepAside } = useStepAsideForAccount();
  const handleInstall = useInstallAndLand(link, landing, onClose, chat);
  const autoInstallSettled =
    origin === 'in-app' &&
    link.entity === 'agent' &&
    landing.state.phase === 'ready' &&
    !landing.detecting &&
    !landing.agentReadinessLoading &&
    !landing.agentReviewLoading;
  const autoInstallAllowed =
    landing.state.phase === 'ready' &&
    isClickedAgentRevision(link, landing.state.snapshot) &&
    landing.installed === null &&
    !landing.mayHaveOtherCopy &&
    landing.verificationError === '' &&
    !landing.needsRefresh;
  const autoInstallDecidedLinkRef = useRef<DeepLinkShareOpenEvent | null>(null);
  const resolveFailed =
    origin === 'in-app' &&
    link.entity === 'agent' &&
    landing.state.phase === 'error';
  useEffect(() => {
    if (!resolveFailed) return;
    const decided = autoInstallDecidedLinkRef.current;
    if (decided !== null && isSameShareLink(decided, link)) return;
    autoInstallDecidedLinkRef.current = link;
    forgetClickedAgentRevision(link);
  }, [resolveFailed, link]);
  useEffect(() => {
    if (!autoInstallSettled) return;
    const decided = autoInstallDecidedLinkRef.current;
    if (decided !== null && isSameShareLink(decided, link)) return;
    autoInstallDecidedLinkRef.current = link;
    forgetClickedAgentRevision(link);
    if (!autoInstallAllowed) return;
    handleInstall('installed').catch((error: unknown) => {
      reportClientAppError(error);
    });
  }, [autoInstallSettled, autoInstallAllowed, handleInstall, link]);
  const [confirmingReplace, setConfirmingReplace] =
    useState<PublicShareInstalledTarget | null>(null);
  const reviewedInstalled = landing.installed;
  useEffect(() => {
    setConfirmingReplace(null);
  }, [reviewedInstalled]);
  const { uninstall } = landing;
  const handleUninstall = useCallback(async (): Promise<boolean> => {
    const navigation = useNavigationStore.getState();
    if (navigation.shareInstallBusy) return false;
    navigation.setShareInstallBusy(true);
    try {
      return await uninstall();
    } finally {
      useNavigationStore.getState().setShareInstallBusy(false);
    }
  }, [uninstall]);
  const handleSubmittingChange = useCallback((submitting: boolean): void => {
    useNavigationStore.getState().setShareInstallBusy(submitting);
  }, []);

  const publisher =
    snapshot?.entity === 'skill' ||
    (snapshot?.entity === 'plugin' && snapshot.sharedBy !== undefined) ? (
      renderShareAttribution(
        scopedShareAttribution(snapshot, personalOrganizationId),
      )
    ) : snapshot?.authorUsername ? (
      <>
        Shared by{' '}
        <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
          {snapshot.authorUsername}
        </span>
      </>
    ) : undefined;

  if (installReview !== null && snapshot?.entity === 'automation') {
    return (
      <InstallSharedAutomationModal
        onCreateProject={handleCreateProject}
        detail={{
          id: snapshot.externalId,
          contentHash: snapshot.contentHash,
          automation: snapshot.automation,
        }}
        source={
          snapshot.sourceKind === 'curated'
            ? 'curated'
            : link.audience === 'TEAM' || link.audience === 'ORGANIZATION'
              ? 'shared'
              : 'public'
        }
        {...(installReview.staleActivity
          ? { staleActivities: [installReview.staleActivity] }
          : {})}
        workspaces={installWorkspaces}
        {...(publisher !== undefined ? { subtitle: publisher } : {})}
        onSubmittingChange={handleSubmittingChange}
        onClose={handleInstallReviewClose}
        onDone={handleInstallReviewDone}
      />
    );
  }

  const entity: ShareInstallEntity = isShareInstallEntity(link.entity)
    ? link.entity
    : 'workspace';
  const noun = shareInstallEntityNoun(entity);
  const placeholder = shareInstallPlaceholderTitle(entity);
  const title = snapshotName(snapshot) ?? placeholder;
  const typeLabel = shareInstallTypeLabel(entity);
  const {
    state,
    installed,
    installing,
    uninstalling,
    installError,
    installProgress,
    installStatus,
    installUnavailable,
    detecting,
    agentReadinessLoading,
    agentReviewLoading,
  } = landing;

  const description =
    snapshot !== null
      ? (shareInstallDescription(snapshot) ??
        shareInstallDefaultDescription(entity))
      : undefined;

  const effectParts =
    state.phase !== 'ready' ||
    installed !== null ||
    landing.verificationError !== ''
      ? null
      : snapshot?.entity === 'skill'
        ? shareInstallSkillEffectParts(
            skillShareInstallScope(snapshot, personalOrganizationId),
          )
        : snapshot?.entity === 'plugin' &&
            snapshot.ref.type !== 'skill' &&
            snapshot.marketplaceOrigin !== ''
          ? shareInstallPluginEffectParts(snapshot.marketplaceOrigin)
          : snapshot?.entity === 'workspace' &&
              !detecting &&
              !landing.needsRefresh
            ? shareInstallProjectEffectParts(
                projectInstallDestination(
                  scopingContext !== undefined
                    ? SHARED_WORKSPACE_TEMPLATE_CREATE_DESTINATION
                    : null,
                  organizations,
                ),
              )
            : null;
  const effect =
    effectParts !== null ? renderCopyParts(effectParts) : undefined;

  let primary: ShareInstallDialogPrimary | undefined;
  let blocker: string | undefined;
  let status: JSX.Element | undefined;
  let menu: JSX.Element | undefined;
  let replaceConfirm: JSX.Element | undefined;

  if (state.phase === 'error') {
    blocker = shareLandingErrorCopy(
      state.reason,
      entity,
      state.organization?.name,
    );
    const recovery = shareLandingRecovery(state.reason, landing, {
      onOpenAccountSurface: stepAside,
    });
    if (recovery !== undefined) {
      primary = {
        label: recovery.label,
        testId: recovery.testId,
        onClick: recovery.onClick,
      };
    }
  } else if (state.phase === 'ready' && snapshot !== null) {
    const opensReview = landing.openingInstallReview;
    const updateAvailable =
      installed !== null &&
      (installed.entity === 'pipeline' ||
        installed.entity === 'automation' ||
        installed.entity === 'skill') &&
      installed.updateAvailable === true;
    const confirmsReplace =
      installed?.entity === 'skill' &&
      installed.replacement?.locallyEdited === true;
    if (landing.verificationError !== '' || landing.needsRefresh) {
      primary = {
        label: 'Try again',
        testId: 'deep-link-share-retry',
        disabled: detecting || installing || uninstalling,
        onClick: landing.refresh,
      };
    } else if (installed === null || updateAvailable) {
      primary = {
        label: shareInstallActionLabel(
          entity,
          updateAvailable ? 'update' : 'install',
        ),
        busyLabel: shareInstallActionLabel(
          entity,
          updateAvailable ? 'updating' : 'installing',
        ),
        testId: updateAvailable
          ? 'deep-link-share-update'
          : 'deep-link-share-install',
        busy: installing,
        disabled:
          detecting ||
          agentReadinessLoading ||
          agentReviewLoading ||
          opensReview,
        onClick: (): void => {
          if (confirmsReplace) {
            setConfirmingReplace(installed);
            return;
          }
          void handleInstall(updateAvailable ? 'updated' : 'installed');
        },
      };
    } else if (
      installed.entity === 'plugin' &&
      chat.plugin.target !== null &&
      chat.plugin.current
    ) {
      const chatTarget = chat.plugin.target;
      primary = {
        label: renderTurnOnInChatLabel(chat.plugin.title),
        busyLabel: SHARE_INSTALL_TURNING_ON_LABEL,
        busy: turningOn,
        testId: 'deep-link-share-turn-on-in-chat',
        disabled: uninstalling || turningOn,
        onClick: (): void => {
          setTurningOn(true);
          void landing
            .turnOnInChat(installed, chatTarget)
            .then(async (outcome): Promise<void> => {
              if (outcome !== 'enabled') {
                setTurningOn(false);
                notifyTurnOnInChatFailure(outcome);
                return;
              }
              flushSync(onClose);
              if (
                useNavigationStore.getState().pendingShareInstall === undefined
              ) {
                await returnToPluginChat(chatTarget);
              }
            });
        },
      };
    } else if (
      installed.entity === 'skill' &&
      chat.skill.target !== null &&
      chat.skill.current
    ) {
      const chatTarget = chat.skill.target;
      primary = {
        label: shareInstallActionLabel(entity, 'use-in-chat'),
        testId: 'deep-link-share-use-in-chat',
        disabled: uninstalling,
        onClick: (): void => {
          void landing
            .insertInChat(installed, chatTarget)
            .then((outcome): void => {
              if (outcome !== 'inserted') {
                notifyUseInChatFailure(outcome);
                return;
              }
              flushSync(onClose);
              if (
                useNavigationStore.getState().pendingShareInstall ===
                  undefined &&
                isShareChatTargetCurrent(chatTarget)
              ) {
                document.dispatchEvent(
                  new CustomEvent('canopy:focus-chat-input'),
                );
              }
            });
        },
      };
    } else {
      primary = {
        label: shareInstallActionLabel(entity, 'open'),
        testId: 'deep-link-share-open',
        disabled: uninstalling,
        onClick: (): void => {
          onClose();
          openInstalledResult(installed);
        },
      };
    }
    if (installed !== null) {
      status = (
        <span data-testid="deep-link-share-installed-status">
          {installedStatus(
            installed,
            installStatus,
            snapshot?.entity === 'plugin' && snapshot.marketplaceOrigin !== ''
              ? snapshot.marketplaceOrigin
              : null,
            installedProjectDestination,
          )}
          {installed.entity === 'collection' &&
            installUnavailable.map((item, index) => (
              <span
                key={`${item.name}:${index}`}
                className="block"
                data-testid="deep-link-share-unavailable-item"
              >
                <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{item.name}</span>
                {`: ${item.reason}`}
              </span>
            ))}
        </span>
      );
      menu = (
        <InstalledShareMenu
          busy={installing || uninstalling}
          placement="above"
          uninstallTitle={`Uninstall this ${noun}?`}
          testIds={{
            kebab: 'deep-link-share-kebab',
            menu: 'deep-link-share-menu',
            manage: 'deep-link-share-manage',
            uninstall: 'deep-link-share-uninstall',
            uninstallConfirm: 'deep-link-share-uninstall-confirm',
            uninstallDialog: 'deep-link-share-uninstall-dialog',
          }}
          onManage={(): void => {
            landing.manage(onClose);
          }}
          {...(offersUninstall(installed)
            ? { onUninstall: handleUninstall }
            : {})}
          uninstallErrorRecorded={landing.uninstallErrorRecorded}
        />
      );
    }
    if (
      installed?.entity === 'skill' &&
      confirmingReplace === installed &&
      !installing
    ) {
      replaceConfirm = (
        <ConfirmDialog
          title="Replace your edits?"
          message={
            <>
              Updating replaces the instructions in “
              <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
                {installed.skillName}
              </span>
              ” with the shared version, including any changes you made.
            </>
          }
          confirmLabel="Update"
          destructive
          dataTestId="deep-link-share-replace-dialog"
          confirmTestId="deep-link-share-replace-confirm"
          cancelTestId="deep-link-share-replace-cancel"
          onCancel={(): void => {
            setConfirmingReplace(null);
          }}
          onConfirm={(): void => {
            setConfirmingReplace(null);
            void handleInstall('updated');
          }}
        />
      );
    }
    if (installing && installProgress !== '') blocker = installProgress;
    if (landing.verificationError !== '') blocker = landing.verificationError;
    if (installError !== '') blocker = installError;
  }

  if (steppedAside) return null;

  return (
    <>
      <ShareInstallDialog
        title={title}
        typeLabel={typeLabel}
        publisher={publisher}
        description={description}
        effect={effect}
        loading={
          state.phase === 'loading' ||
          (state.phase === 'ready' && landing.openingInstallReview) ? (
            <LoadingRegion
              layout="intrinsic"
              slowNote={`Still loading ${placeholder.toLowerCase()}…`}
            />
          ) : undefined
        }
        blocker={blocker}
        status={status}
        statusTestId="share-install-status"
        primary={primary}
        menu={menu}
        busy={installing || uninstalling}
        onClose={onClose}
        titleId="deep-link-share-landing-title"
        dataTestId="deep-link-share-landing"
      />
      {replaceConfirm}
    </>
  );
}

function useInstallAndLand(
  link: DeepLinkShareOpenEvent,
  landing: PublicShareLanding,
  onClose: () => void,
  chat: ShareChatTargets,
): (outcome: 'installed' | 'updated') => Promise<void> {
  const { install, insertInChat, turnOnInChat } = landing;
  const {
    skill: { target: chatTarget },
    plugin: { target: pluginTarget },
    openedOverChat,
    isUnchanged,
  } = chat;
  return useCallback(
    async (outcome: 'installed' | 'updated'): Promise<void> => {
      const stagesTry = link.intent === 'try' && hasTryNow(link.entity);
      const navigation = useNavigationStore.getState();
      if (navigation.shareInstallBusy) return;
      navigation.setShareInstallBusy(true);
      let result: Awaited<ReturnType<typeof install>> = null;
      let opensHeld = false;
      let keepsOpen = false;
      let contextUnchanged = false;
      const workspaceInstall = link.entity === 'workspace';
      const contextStore = useWorkspaceContextStore;
      const initialContext = contextStore.getState();
      let workspaceContextChanged = false;
      const stopWatchingContext = workspaceInstall
        ? contextStore.subscribe((state): void => {
            if (state.state.revision !== initialContext.state.revision) {
              workspaceContextChanged = true;
            }
          })
        : undefined;
      const accountUnchanged = (): boolean =>
        !workspaceInstall ||
        contextStore.getState().accountEpoch === initialContext.accountEpoch;
      const request = navigation.pendingShareInstall;
      try {
        result = await install();
      } finally {
        const held = useNavigationStore.getState().heldShareInstall;
        stopWatchingContext?.();
        contextUnchanged = isUnchanged() && !workspaceContextChanged;
        useNavigationStore.getState().setShareInstallBusy(false);
        opensHeld =
          useNavigationStore.getState().pendingShareInstall !== request &&
          (held === undefined || !isSameShareLink(held.link, link));
        keepsOpen =
          result !== null &&
          result.unavailable.length > 0 &&
          held === undefined &&
          !opensHeld &&
          !stagesTry &&
          accountUnchanged();
        if (
          result !== null &&
          !keepsOpen &&
          !opensHeld &&
          !stagesTry &&
          accountUnchanged()
        ) {
          if (held !== undefined && isSameShareLink(held.link, link)) {
            useNavigationStore.getState().consumeShareInstall();
          } else onClose();
        }
      }
      if (result === null || keepsOpen || stagesTry || !accountUnchanged())
        return;
      const installedTarget = result.target;
      if (
        opensHeld ||
        ((installedTarget.entity === 'skill' ||
          installedTarget.entity === 'workspace') &&
          !contextUnchanged)
      ) {
        announceInstall({
          target: installedTarget,
          outcome,
          status: result.status,
          partial: result.partial,
        });
        return;
      }
      if (
        installedTarget.entity === 'skill' &&
        !result.partial &&
        chatTarget !== null
      ) {
        const message = installRevealNotice('skill', outcome, result.status);
        if (
          useNavigationStore.getState().pendingShareInstall === undefined &&
          isShareChatTargetCurrent(chatTarget)
        ) {
          offerUseInChat({
            message,
            target: chatTarget,
            stage: () => insertInChat(installedTarget, chatTarget),
          });
          return;
        }
        announceInstall({
          target: installedTarget,
          outcome,
          status: result.status,
          partial: result.partial,
        });
        return;
      }
      if (
        installedTarget.entity === 'plugin' &&
        !result.partial &&
        pluginTarget !== null
      ) {
        if (
          useNavigationStore.getState().pendingShareInstall === undefined &&
          isPluginChatTargetCurrent(pluginTarget)
        ) {
          if (!openedOverChat) openInstalledResult(installedTarget);
          offerTurnOnInChat({
            message: installRevealNotice('plugin', outcome, result.status),
            target: pluginTarget,
            title: pluginChatTargetTitle(pluginTarget),
            stage: () => turnOnInChat(installedTarget, pluginTarget),
          });
          return;
        }
        if (openedOverChat) {
          announceInstall({
            target: installedTarget,
            outcome,
            status: result.status,
            partial: result.partial,
          });
          return;
        }
      }
      openInstallReveal({
        target: result.target,
        outcome,
        status: result.status,
        partial: result.partial,
      });
    },
    [
      install,
      insertInChat,
      turnOnInChat,
      link,
      onClose,
      chatTarget,
      pluginTarget,
      openedOverChat,
      isUnchanged,
    ],
  );
}

const shareLandingKeys = new WeakMap<PendingShareInstall, number>();
let nextShareLandingKey = 0;
function shareLandingInstanceKey(request: PendingShareInstall): number {
  const existing = shareLandingKeys.get(request);
  if (existing !== undefined) return existing;
  nextShareLandingKey += 1;
  shareLandingKeys.set(request, nextShareLandingKey);
  return nextShareLandingKey;
}

function ShareUpdateRequiredNotice({
  onClose,
}: {
  onClose: () => void;
}): JSX.Element {
  const recovery = shareUpdateRequiredRecovery();
  return (
    <ShareInstallDialog
      title={SHARE_UPDATE_REQUIRED_TITLE}
      blocker={shareUpdateRequiredCopy()}
      primary={{
        label: recovery.label,
        testId: recovery.testId,
        onClick: recovery.onClick,
      }}
      onClose={onClose}
      titleId="deep-link-share-update-title"
      dataTestId="deep-link-share-update-notice"
    />
  );
}

export function ShareInstallModalHost(): JSX.Element | null {
  const pending: PendingShareInstall | undefined = useNavigationStore(
    (s) => s.pendingShareInstall,
  );
  const busy = useNavigationStore((s) => s.shareInstallBusy);
  const onboardingActive = useOnboardingActiveStore((s) => s.active);
  const updateNoticeOpen = useNavigationStore((s) => s.shareUpdateNoticeOpen);
  const handleClose = useCallback((): void => {
    const navigation = useNavigationStore.getState();
    if (navigation.pendingShareInstall === pending)
      navigation.consumeShareInstall();
  }, [pending]);
  const closeUpdateNotice = useCallback((): void => {
    useNavigationStore.getState().closeShareUpdateNotice();
  }, []);
  if (onboardingActive && !busy) return null;
  if (!pending) {
    return updateNoticeOpen ? (
      <ShareUpdateRequiredNotice onClose={closeUpdateNotice} />
    ) : null;
  }
  const { link, origin } = pending;
  if (link.entity === 'bot') {
    return (
      <InstallSharedBotModal
        key={shareLandingInstanceKey(pending)}
        link={link}
        origin={origin}
        onClose={handleClose}
        {...(pending.suggestion === undefined
          ? {}
          : { onHideSuggestion: pending.suggestion.hide })}
      />
    );
  }
  return (
    <ShareInstallModal
      key={shareLandingInstanceKey(pending)}
      link={link}
      origin={origin}
      {...(pending.skillTarget ? { skillTarget: pending.skillTarget } : {})}
      onClose={handleClose}
    />
  );
}
