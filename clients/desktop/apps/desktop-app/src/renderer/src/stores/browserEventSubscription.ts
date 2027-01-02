import type {
  BrowserEvent,
  BrowserHandoff,
  BrowserHandoffEvent,
  BrowserOpenLinkRequestResolution,
  BrowserServiceEvent,
  BrowserSessionSnapshot,
} from '@canopy/desktop-shared/types';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import {
  ensureBrowserWorktreeHydrated,
  findWorktreeKeyForBrowser,
  isBrowserOpenCancelled,
  type OpenBrowserOptions,
  selectBrowserHandoff,
  useBrowserStore,
} from './browserStore';
import { stageBrowserElementPick } from '@/lib/browserPickAttachment';
import { requestBrowserUrlFocus } from '@/lib/browserUrlFocus';
import { requestBrowserPanel } from '@/lib/browserPanelActivation';
import { isAllowedInAppBrowserUrl } from '@/lib/browserUrl';
import {
  canNavigateToToastWorktree,
  navigateToToastWorktree,
} from '@/lib/toastWorktreeNavigation';
import { openInWorkspaceContextAsync } from '@/lib/contextScope';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import {
  getBrowserUserInteractionGeneration,
  noteBrowserUserInteraction,
} from '@/lib/browserUserInteraction';
import { useChatStore } from '@/stores/chatStore';
import { raiseLocalOnlyConflictToast } from '@/lib/localOnlyConflictToast';
import { showLinkOpenFailureToast } from '@/lib/linkOpenFailureToast';
import {
  openSettingsPathInApp,
  settingsPathOpensInApp,
} from '@/lib/navigation/settings-destinations';
import { routeBrowserFindResult } from '@/stores/browserFindController';
import {
  announcePreviewEnded,
  useRemotePreviewStore,
} from '@/stores/remotePreviewStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { addToast } from '@/stores/toastStore';
import { isLinkBrowserTargetAvailable } from './linkBrowserTargetReporter';
import { useSurfaceFindStore } from '@/stores/surfaceFindStore';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

let unsubscribe: (() => void) | null = null;
const pendingAppLinkOpens = new Map<string, Promise<AppLinkPlacement>>();

function isCurrentBrowserEvent(event: BrowserEvent): boolean {
  if (!('browserId' in event)) return true;
  if (event.type === 'transfer' || event.type === 'download-blocked') {
    return true;
  }
  const current = Object.values(useBrowserStore.getState().worktrees)
    .map((bucket) => bucket.browsers[event.browserId])
    .find(Boolean);
  if (!current?.profile) return true;
  const snapshotEvent =
    event.type === 'snapshot' ||
    event.type === 'load-failed' ||
    event.type === 'open-requested' ||
    event.type === 'shortcut' ||
    event.type === 'new-tab-requested';
  const generation =
    event.runtimeGeneration ??
    (snapshotEvent ? event.snapshot.profile?.runtimeGeneration : undefined);
  return (
    generation !== undefined &&
    (snapshotEvent
      ? generation >= current.profile.runtimeGeneration
      : generation === current.profile.runtimeGeneration)
  );
}

function handleBrowserEvent(event: BrowserServiceEvent): void {
  if (event.type === 'handoff-requested' || event.type === 'handoff-released') {
    handleBrowserHandoffEvent(event);
    return;
  }
  if (!isCurrentBrowserEvent(event)) return;
  const store = useBrowserStore.getState();
  switch (event.type) {
    case 'snapshot':
    case 'load-failed':
      store.applySnapshot(event.snapshot);
      return;
    case 'open-pending':
      void revealPendingBrowser(event).catch(() => undefined);
      return;
    case 'open-requested':
      trackRequestedReveal(
        event.browserId,
        revealRequestedBrowser(event).catch(() => undefined),
      );
      return;
    case 'shortcut':
      void handleBrowserShortcutEvent(event).catch(() => undefined);
      return;
    case 'new-tab-requested':
      void openBrowserTab(
        event.snapshot,
        { url: event.url, browserId: event.newBrowserId },
        event.presentation === 'background'
          ? { focus: false, preserveSelection: true }
          : undefined,
      ).catch(() => undefined);
      return;
    case 'user-interaction':
      noteBrowserUserInteraction();
      return;
    case 'find-result':
      routeBrowserFindResult(event);
      return;
    case 'app-link-open-requested':
      void handleAppLinkOpenRequest(event).catch(() => undefined);
      return;
    case 'settings-link-open-requested':
      void handleSettingsLinkOpenRequest(event).catch(() => undefined);
      return;
    case 'app-link-local-only-conflict':
      raiseLocalOnlyConflictToast(event.url);
      return;
    case 'terminal-page-open-requested':
      void handleTerminalPageOpenRequest(event).catch((error: unknown) => {
        reportClientAppError(error);
      });
      return;
    case 'destroyed':
      useRemotePreviewStore.getState().tabClosed(event.browserId);
      pendingHandoffFocus.get(event.browserId)?.();
      void import('@/lib/panels/browser-panel-activation')
        .then((activation) => {
          activation.cancelQueuedBrowserActivation(event.browserId);
        })
        .catch(() => undefined);
      void import('@/lib/panels/browser-panel-sync')
        .then((sync) => {
          if (isCurrentBrowserEvent(event))
            sync.handleBrowserDestroyedEvent(event.browserId);
        })
        .catch(() => undefined);
      if (pendingAgentOpens.delete(event.browserId)) {
        destroyedAgentOpens.add(event.browserId);
        setTimeout(() => destroyedAgentOpens.delete(event.browserId), 60_000);
      }
      store.settleExternalBrowserOpen(event.browserId);
      return;
    case 'console':
      store.appendConsoleEntry(event.browserId, event.entry);
      return;
    case 'network':
      store.upsertNetworkEntry(event.browserId, event.entry);
      return;
    case 'recording-step':
      store.appendRecordingStep(event.browserId, event.step);
      return;
    case 'recording-state':
      store.setRecordingState(event.browserId, event.recording);
      return;
    case 'dialog-opened':
      store.setDialog(event.browserId, event.dialog);
      return;
    case 'dialog-closed':
      store.clearDialog(event.browserId, event.dialogId);
      return;
    case 'file-chooser':
      store.setFileChooser(event.browserId, event.chooser);
      return;
    case 'print-request':
      store.setPrintRequest(event.browserId, event.request);
      return;
    case 'auth-request':
      store.setAuthRequest(event.browserId, event.request);
      return;
    case 'element-picked':
      void stageBrowserElementPick(event.snapshot);
      return;
    case 'transfer':
      store.upsertTransfer(event.browserId, event.transfer);
      return;
    case 'download-blocked':
      store.noteDownloadsBlocked(event.browserId, event.blockedCount);
      return;
    case 'remote-preview-opened':
      store.registerBrowserSnapshot(event.snapshot);
      useRemotePreviewStore.getState().opened(event.snapshot);
      return;
    case 'remote-preview-certificate': {
      const context = readRemoteControlContext();
      if (context.mode === 'remote' && context.deviceId === event.deviceId)
        useRemotePreviewStore.getState().setCertificateRequest(event.request);
      return;
    }
    case 'remote-preview-closed': {
      const hadTabs = useRemotePreviewStore.getState().tabs.length > 0;
      useRemotePreviewStore.getState().previewEnded();
      const context = readRemoteControlContext();
      if (hadTabs && context.mode === 'remote')
        announcePreviewEnded((message) => addToast(message, 'info'));
      return;
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

async function handleBrowserShortcutEvent(
  event: Extract<BrowserEvent, { type: 'shortcut' }>,
): Promise<void> {
  if (event.action === 'focus-address-bar') {
    requestBrowserUrlFocus(event.browserId);
    return;
  }
  if (event.action === 'toggle-sidebar') {
    useSidebarStore.getState().toggleHidden();
    return;
  }
  if (event.action === 'find-in-page') {
    useSurfaceFindStore.getState().openFor('browser', event.browserId);
    return;
  }
  if (event.action === 'close-tab') {
    const [{ findBrowserPanelBindings }, { closePanelTab }] = await Promise.all(
      [
        import('@/lib/panels/browser-panel-sync'),
        import('@/lib/panels/chat-panel-sync'),
      ],
    );
    for (const { layoutKey, groupId, panelId } of findBrowserPanelBindings(
      event.browserId,
    )) {
      closePanelTab(layoutKey, groupId, panelId);
    }
    return;
  }
  if (
    event.action === 'select-next-tab' ||
    event.action === 'select-previous-tab'
  ) {
    const [{ findBrowserPanelBindings }, { selectAdjacentPanelTab }] =
      await Promise.all([
        import('@/lib/panels/browser-panel-sync'),
        import('@/lib/panels/commands'),
      ]);
    const [binding] = findBrowserPanelBindings(event.browserId);
    if (binding !== undefined) {
      selectAdjacentPanelTab(
        binding.layoutKey,
        { groupId: binding.groupId, panelId: binding.panelId },
        event.action === 'select-next-tab' ? 'next' : 'previous',
      );
    }
    return;
  }
  if (!isCurrentBrowserEvent(event)) return;
  const browserId = await openBrowserTab(event.snapshot);
  if (browserId === null) return;
  const { isBrowserPanelShown } =
    await import('@/lib/panels/browser-panel-activation');
  const { projectId, worktreeId } = event.snapshot;
  if (isBrowserPanelShown(projectId, worktreeId, browserId)) {
    requestBrowserUrlFocus(browserId);
  }
}

async function openBrowserTab(
  opener: BrowserSessionSnapshot,
  options?: OpenBrowserOptions,
  placement?: Parameters<typeof requestBrowserPanel>[4],
): Promise<string | null> {
  const { projectId, worktreeId } = opener;
  const opened = useBrowserStore
    .getState()
    .openBrowser(projectId, worktreeId, options);
  if (opened === null) return null;
  const { browserId } = opened;
  const activated = await requestBrowserPanel(
    projectId,
    worktreeId,
    browserId,
    undefined,
    { ...placement, openerBrowserId: opener.id },
  ).catch(() => false);
  if (activated) return browserId;
  const { discardOpenedBrowser } =
    await import('@/lib/panels/browser-panel-sync');
  await discardOpenedBrowser(projectId, worktreeId, browserId);
  return null;
}

const requestedReveals = new Map<string, Promise<void>>();
const pendingHandoffFocus = new Map<string, () => void>();

function trackRequestedReveal(browserId: string, reveal: Promise<void>): void {
  requestedReveals.set(browserId, reveal);
  void reveal.finally(() => {
    if (requestedReveals.get(browserId) === reveal) {
      requestedReveals.delete(browserId);
    }
  });
}

function handleBrowserHandoffEvent(event: BrowserHandoffEvent): void {
  const outcome = useBrowserStore.getState().applyBrowserHandoffEvent(event);
  if (outcome !== 'requested' || event.type !== 'handoff-requested') return;
  void focusRequestedHandoff(event.handoff).catch(() => undefined);
}

function isHandoffAttentionCurrent(handoff: BrowserHandoff): boolean {
  const selected = useChatStore.getState().selectedWorktree;
  return (
    selected?.projectId === handoff.projectId &&
    selected.worktreeId === handoff.worktreeId &&
    selectBrowserHandoff(
      useBrowserStore.getState(),
      handoff.projectId,
      handoff.worktreeId,
    )?.handoffId === handoff.handoffId
  );
}

async function focusRequestedHandoff(handoff: BrowserHandoff): Promise<void> {
  if (!isHandoffAttentionCurrent(handoff)) return;
  let superseded = false;
  const cancel = (): void => {
    superseded = true;
  };
  pendingHandoffFocus.get(handoff.browserId)?.();
  pendingHandoffFocus.set(handoff.browserId, cancel);
  const key = `${handoff.projectId}/${handoff.worktreeId}`;
  const interactionGeneration = getBrowserUserInteractionGeneration();
  const unsubscribeSelection = useChatStore.subscribe((state, previous) => {
    if (
      state.selectedWorktree?.projectId !==
        previous.selectedWorktree?.projectId ||
      state.selectedWorktree?.worktreeId !==
        previous.selectedWorktree?.worktreeId ||
      state.worktreeChats[key]?.activeTabId !==
        previous.worktreeChats[key]?.activeTabId
    )
      cancel();
  });
  const onUserInput = (event: Event): void => {
    if (event.isTrusted) cancel();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', onUserInput, true);
    document.addEventListener('keydown', onUserInput, true);
  }
  let expiry: ReturnType<typeof setTimeout> | undefined;
  try {
    const placed = await Promise.race([
      Promise.resolve(requestedReveals.get(handoff.browserId)).then(() => true),
      new Promise<boolean>((resolve) => {
        expiry = setTimeout(() => resolve(false), 5_000);
      }),
    ]);
    const browser =
      useBrowserStore.getState().worktrees[key]?.browsers[handoff.browserId];
    if (
      !placed ||
      superseded ||
      !isHandoffAttentionCurrent(handoff) ||
      !browser ||
      browser.status === 'failed' ||
      browser.profile?.runtimeGeneration !== handoff.runtimeGeneration ||
      getBrowserUserInteractionGeneration() !== interactionGeneration
    )
      return;
    const sameWorktreeOrigin =
      handoff.origin.projectId === handoff.projectId &&
      handoff.origin.worktreeId === handoff.worktreeId;
    await requestBrowserPanel(
      handoff.projectId,
      handoff.worktreeId,
      handoff.browserId,
      sameWorktreeOrigin ? handoff.origin.chatTabId : undefined,
      { focus: true, queue: false },
    );
  } finally {
    if (expiry !== undefined) clearTimeout(expiry);
    unsubscribeSelection();
    if (pendingHandoffFocus.get(handoff.browserId) === cancel)
      pendingHandoffFocus.delete(handoff.browserId);
    if (typeof document !== 'undefined') {
      document.removeEventListener('pointerdown', onUserInput, true);
      document.removeEventListener('keydown', onUserInput, true);
    }
  }
}

const pendingAgentOpens = new Set<string>();
const destroyedAgentOpens = new Set<string>();

async function revealPendingBrowser(
  event: Extract<BrowserEvent, { type: 'open-pending' }>,
): Promise<void> {
  const { projectId, worktreeId, browserId } = event;
  pendingAgentOpens.add(browserId);
  useBrowserStore.getState().trackExternalBrowserOpen({
    projectId,
    worktreeId,
    browserId,
    ...(event.url !== undefined ? { url: event.url } : {}),
  });
  await requestBrowserPanel(
    projectId,
    worktreeId,
    browserId,
    event.originChatTabId,
    {
      focus: false,
      ...(event.presentation === 'background'
        ? { preserveSelection: true }
        : {}),
    },
  );
}

async function revealRequestedBrowser(
  event: Extract<BrowserEvent, { type: 'open-requested' }>,
): Promise<void> {
  const { registerPendingBrowserActivation } =
    await import('@/lib/panels/browser-panel-activation');
  const release = registerPendingBrowserActivation(event.browserId);
  try {
    await ensureBrowserWorktreeHydrated(
      event.snapshot.projectId,
      event.snapshot.worktreeId,
    ).catch(() => undefined);
    if (!isCurrentBrowserEvent(event)) return;
    if (destroyedAgentOpens.delete(event.browserId)) {
      return;
    }
    if (
      pendingAgentOpens.delete(event.browserId) &&
      (isBrowserOpenCancelled(event.browserId) ||
        findWorktreeKeyForBrowser(
          useBrowserStore.getState(),
          event.browserId,
        ) === null)
    ) {
      return;
    }
    useBrowserStore.getState().registerBrowserSnapshot(event.snapshot);
    useBrowserStore.getState().settleExternalBrowserOpen(event.browserId);
    const activated = await requestBrowserPanel(
      event.snapshot.projectId,
      event.snapshot.worktreeId,
      event.browserId,
      event.originChatTabId,
      {
        focus: false,
        ...(event.presentation === 'background'
          ? { preserveSelection: true }
          : {}),
      },
    );
    if (!activated && event.createdNewSession) {
      try {
        await useBrowserStore
          .getState()
          .destroyBrowser(
            event.snapshot.projectId,
            event.snapshot.worktreeId,
            event.browserId,
          );
      } catch {
        const { requestBrowserSessionDestruction } =
          await import('@/lib/panels/browser-panel-sync');
        requestBrowserSessionDestruction(
          event.snapshot.projectId,
          event.snapshot.worktreeId,
          event.browserId,
        );
      }
    }
  } finally {
    release();
  }
}

async function handleAppLinkOpenRequest(
  event: Extract<BrowserEvent, { type: 'app-link-open-requested' }>,
): Promise<void> {
  const selection = useChatStore.getState().selectedWorktree;
  const mainWindowAppLink =
    event.source === 'app-link' &&
    (typeof document === 'undefined' ||
      document.body.dataset.rendererSurface !== 'app-advisor');
  const handled =
    selection !== null &&
    !isCustomBotProject(selection.projectId) &&
    (!mainWindowAppLink || isLinkBrowserTargetAvailable());
  const accepted = await window.api.browser
    .resolveOpenLinkRequest({
      requestId: event.requestId,
      handled,
      phase: 'acknowledge',
    })
    .catch(() => false);
  const fromLinkMenu = event.source === 'link-context-menu';
  if (selection === null || !handled || !accepted || !event.openInApp) {
    if (fromLinkMenu) showLinkOpenFailureToast(event.url);
    return;
  }
  if (!event.awaitCompletion) {
    const placement = await openAppLinkOnce(
      selection.projectId,
      selection.worktreeId,
      event.url,
      !fromLinkMenu,
    );
    if (fromLinkMenu && placement === null) {
      showLinkOpenFailureToast(event.url);
    }
    return;
  }

  const reserved = await window.api.browser
    .resolveOpenLinkRequest({
      requestId: event.requestId,
      handled: true,
      phase: 'reserve',
    })
    .catch(() => false);
  if (!reserved) return;

  const placement = await openAppLinkOnce(
    selection.projectId,
    selection.worktreeId,
    event.url,
    false,
  ).catch(() => null);
  const completed = await window.api.browser
    .resolveOpenLinkRequest({
      requestId: event.requestId,
      handled: placement !== null,
      phase: 'complete',
    })
    .catch(() => false);
  if (!completed && placement !== null) {
    await rollbackAppLinkPlacement(
      selection.projectId,
      selection.worktreeId,
      placement,
    );
  }
}

async function handleSettingsLinkOpenRequest(
  event: Extract<BrowserEvent, { type: 'settings-link-open-requested' }>,
): Promise<void> {
  let handled = false;
  try {
    const settingsMounted =
      typeof document === 'undefined' ||
      document.body.dataset.rendererSurface !== 'app-advisor';
    handled = settingsMounted && settingsPathOpensInApp(event.path);
  } catch {}
  const accepted = await window.api.browser
    .resolveOpenLinkRequest({
      requestId: event.requestId,
      handled,
      phase: 'acknowledge',
    })
    .catch(() => false);
  if (!handled || !accepted || openSettingsPathInApp(event.path)) return;
  await window.api.browser.openExternal({ url: event.url });
}

type AppLinkPlacement = {
  browserId: string;
  createdNewSession: boolean;
  previousActiveBrowserId: string | null;
} | null;

function openAppLinkOnce(
  projectId: string,
  worktreeId: string,
  url: string,
  fallbackExternally: boolean,
): Promise<AppLinkPlacement> {
  const key = JSON.stringify([projectId, worktreeId, url, fallbackExternally]);
  const pending = pendingAppLinkOpens.get(key);
  if (pending) return pending;
  const opening = (async (): Promise<AppLinkPlacement> => {
    const placed = await placeAppLinkBrowser(projectId, worktreeId, url).catch(
      () => null,
    );
    if (placed === null && fallbackExternally) {
      await window.api.browser.openExternal({ url });
    }
    return placed;
  })().finally(() => {
    if (pendingAppLinkOpens.get(key) === opening) {
      pendingAppLinkOpens.delete(key);
    }
  });
  pendingAppLinkOpens.set(key, opening);
  return opening;
}

async function placeAppLinkBrowser(
  projectId: string,
  worktreeId: string,
  url: string,
): Promise<AppLinkPlacement> {
  const previousActiveBrowserId =
    useBrowserStore.getState().worktrees[`${projectId}/${worktreeId}`]
      ?.activeBrowserId ?? null;
  const opened = useBrowserStore
    .getState()
    .openUrlFromDevServer(projectId, worktreeId, { url });
  if (opened === null) {
    return null;
  }
  const placement: NonNullable<AppLinkPlacement> = {
    browserId: opened.browserId,
    createdNewSession: opened.createdNewSession,
    previousActiveBrowserId,
  };
  let activated = false;
  try {
    activated = await requestBrowserPanel(
      projectId,
      worktreeId,
      opened.browserId,
    );
  } catch {}
  if (activated && (await opened.ready) !== null) {
    return placement;
  }
  await rollbackAppLinkPlacement(projectId, worktreeId, placement);
  return null;
}

async function rollbackAppLinkPlacement(
  projectId: string,
  worktreeId: string,
  placement: NonNullable<AppLinkPlacement>,
): Promise<void> {
  if (placement.createdNewSession) {
    await destroyCreatedAppLinkBrowser(
      projectId,
      worktreeId,
      placement.browserId,
    );
    return;
  }
  await useBrowserStore
    .getState()
    .setActiveBrowser(projectId, worktreeId, placement.previousActiveBrowserId)
    .catch(() => undefined);
}

async function destroyCreatedAppLinkBrowser(
  projectId: string,
  worktreeId: string,
  browserId: string,
): Promise<void> {
  const { discardOpenedBrowser } =
    await import('@/lib/panels/browser-panel-sync');
  await discardOpenedBrowser(projectId, worktreeId, browserId);
}

type TerminalPagePlacement =
  | { outcome: 'loaded'; browserId: string }
  | { outcome: 'not-started' }
  | { outcome: 'unknown'; failedBrowserId?: string };

async function prepareTerminalPageLayout(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const [activationModule, persistence, layouts] = await Promise.all([
    import('@/lib/panels/browser-panel-activation'),
    import('@/lib/panels/persistence-bridge'),
    import('@/stores/panelLayoutStore'),
  ]);
  activationModule.initBrowserPanelActivation();
  await persistence.ensureWorktreePanelLayout(
    layouts.makeWorktreePanelKey(projectId, worktreeId),
  );
}

async function placeTerminalPage(
  projectId: string,
  worktreeId: string,
  url: string,
): Promise<TerminalPagePlacement> {
  if (
    !isAllowedInAppBrowserUrl(url, useBrowserStore.getState().localServersOnly)
  )
    return { outcome: 'not-started' };
  const prepared = await prepareTerminalPageLayout(projectId, worktreeId).then(
    () => true,
    (error: unknown) => {
      reportClientAppError(error);
      return false;
    },
  );
  if (!prepared) return { outcome: 'not-started' };
  if (
    !isAllowedInAppBrowserUrl(url, useBrowserStore.getState().localServersOnly)
  )
    return { outcome: 'not-started' };
  const opened = useBrowserStore
    .getState()
    .openUrlFromDevServer(projectId, worktreeId, { url });
  if (opened === null) return { outcome: 'not-started' };
  const activation = requestBrowserPanel(
    projectId,
    worktreeId,
    opened.browserId,
  ).catch((error: unknown) => {
    reportClientAppError(error);
    return false;
  });
  const snapshot = await opened.ready;
  const shown = await activation;
  if (snapshot === null) {
    await destroyCreatedAppLinkBrowser(projectId, worktreeId, opened.browserId);
    return { outcome: 'unknown', failedBrowserId: opened.browserId };
  }
  if (snapshot.url === '' || snapshot.url === 'about:blank') {
    await destroyCreatedAppLinkBrowser(projectId, worktreeId, opened.browserId);
    return { outcome: 'unknown' };
  }
  return shown && snapshot.status !== 'failed'
    ? { outcome: 'loaded', browserId: opened.browserId }
    : { outcome: 'unknown' };
}

function showTerminalPageOpenedToast(
  projectId: string,
  worktreeId: string,
  browserId: string,
  url: string,
  elsewhere: boolean,
): void {
  const host = URL.canParse(url) ? new URL(url).host : url;
  addToast(
    `A terminal command opened ${host} in its worktree's browser.`,
    'info',
    undefined,
    {
      title: elsewhere
        ? 'Opened in another worktree'
        : 'Opened in the built-in browser',
      action: {
        label: 'Show',
        testId: 'terminal-page-show',
        onClick: async (): Promise<boolean> => {
          let shown = false;
          await openInWorkspaceContextAsync(projectId, async () => {
            const stillOpen =
              useBrowserStore.getState().worktrees[`${projectId}/${worktreeId}`]
                ?.browsers[browserId] !== undefined;
            if (!stillOpen) return;
            if (!navigateToToastWorktree(projectId, worktreeId)) return;
            useNavigationStore.getState().closeSettings();
            shown = await requestBrowserPanel(projectId, worktreeId, browserId);
          });
          return shown;
        },
      },
      forceInApp: true,
      key: `terminal-page:${browserId}`,
      projectId,
      worktreeId,
    },
  );
}

async function answerTerminalPageRequest(
  resolution: BrowserOpenLinkRequestResolution,
): Promise<boolean> {
  try {
    return await window.api.browser.resolveOpenLinkRequest(resolution);
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

async function handleTerminalPageOpenRequest(
  event: Extract<BrowserEvent, { type: 'terminal-page-open-requested' }>,
): Promise<void> {
  const handled =
    !isCustomBotProject(event.projectId) &&
    canNavigateToToastWorktree(event.projectId, event.worktreeId) &&
    (typeof document === 'undefined' ||
      document.body.dataset.rendererSurface !== 'app-advisor');
  const acknowledged = await answerTerminalPageRequest({
    requestId: event.requestId,
    handled,
    phase: 'acknowledge',
  });
  if (!handled || !acknowledged) return;
  const reserved = await answerTerminalPageRequest({
    requestId: event.requestId,
    handled: true,
    phase: 'reserve',
  });
  if (!reserved) return;
  let placement: TerminalPagePlacement = { outcome: 'unknown' };
  try {
    placement = await placeTerminalPage(
      event.projectId,
      event.worktreeId,
      event.url,
    );
  } catch (error) {
    reportClientAppError(error);
  }
  await answerTerminalPageRequest({
    requestId: event.requestId,
    handled: placement.outcome === 'loaded',
    phase: 'complete',
    ...(placement.outcome === 'unknown'
      ? placement.failedBrowserId !== undefined && {
          failedBrowserId: placement.failedBrowserId,
        }
      : { outcome: placement.outcome }),
  });
  if (placement.outcome !== 'loaded') return;
  const selection = useChatStore.getState().selectedWorktree;
  const elsewhere =
    selection?.projectId !== event.projectId ||
    selection.worktreeId !== event.worktreeId;
  const navigation = useNavigationStore.getState();
  const { isBrowserPanelShown } =
    await import('@/lib/panels/browser-panel-activation');
  if (
    elsewhere ||
    navigation.settingsOpen ||
    navigation.activePage !== 'main' ||
    !isBrowserPanelShown(event.projectId, event.worktreeId, placement.browserId)
  )
    showTerminalPageOpenedToast(
      event.projectId,
      event.worktreeId,
      placement.browserId,
      event.url,
      elsewhere,
    );
}

export async function openAppLinkInWorktreeBrowser(
  projectId: string,
  worktreeId: string,
  url: string,
): Promise<boolean> {
  const placement = await openAppLinkOnce(
    projectId,
    worktreeId,
    url,
    false,
  ).catch(() => null);
  if (placement === null) {
    showLinkOpenFailureToast(url);
    return false;
  }
  return true;
}

export function ensureBrowserEventSubscription(): void {
  if (unsubscribe !== null) {
    return;
  }
  if (typeof window.api.browser.onEvent !== 'function') {
    return;
  }
  unsubscribe = window.api.browser.onEvent(handleBrowserEvent);
}
