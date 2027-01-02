import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  IPC_CHANNELS,
  type ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import {
  visiblePath,
  type CanopyCallerDescriptor,
  type CoreApprovalPendingPresentation,
} from '@canopy/protocol/canopy-core';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { isAgentProviderType } from '../canopy-runtime/agent-provider-type';
import {
  selectApprovalPendingHost,
  type ApprovalPendingHost,
  type DaemonHeldApproval,
} from '../canopy-runtime/daemon-approval-pending-route';
import {
  setDaemonChatActivityListener,
  type DaemonChatActivityScope,
} from '../canopy-runtime/daemon-chat-activity';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getWindowOfChat } from '../lib/chat-window';
import { getMainWindow } from '../lib/main-window-focus';
import { windowClientPresence } from '../lib/window-client-presence';
import { isOutboundMessageBlocked } from '../lib/web-contents-send';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { getAttentionTracker } from '../services/attention-tracker';
import {
  cardTargetOf,
  isApprovalOpenedByMain,
  markApprovalDelivered,
  markApprovalSettled,
  registerPendingApproval,
  type PendingApprovalPresentation,
} from './pending-approvals';

const MAX_WATCHED_SCOPES = 32;
const LIST_CONCURRENCY = 4;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

interface Card {
  readonly event: PendingApprovalPresentation;
  policyRevision: number;
  shownIn: SendableBrowserWindow | null;
}

interface Watch {
  readonly scope: DaemonChatActivityScope;
  readonly cards: Map<string, Card>;
  ended: boolean;
  close: (() => void) | null;
}

export interface DaemonRequestCardsOptions {
  readonly getWindow: () => SendableBrowserWindow | null;
  readonly getWindowOfChat?: (
    chat: Pick<Card['event'], 'projectId'>,
  ) => SendableBrowserWindow | null;
  readonly listScopes: () => Promise<readonly DaemonChatActivityScope[]>;
  readonly retryMinMs?: number;
  readonly isBridge?: (window: SendableBrowserWindow) => boolean;
}

type ReadHeld = () => Promise<readonly DaemonHeldApproval[] | null>;

export interface DaemonRequestCards {
  connected(): void;
  changed(scope: DaemonChatActivityScope): void;
  listed(host: ApprovalPendingHost, read: ReadHeld): ReturnType<ReadHeld>;
  dispose(): void;
}

const keyOf = (scope: DaemonChatActivityScope): string =>
  JSON.stringify([scope.projectId, scope.worktreeId]);

function withWholePath(
  details: CoreApprovalPendingPresentation['details'],
): PendingApprovalPresentation['details'] {
  if (details.kind === 'agent-secret-use') {
    const { displayPath, displayFolder, ...use } = details;
    return {
      ...use,
      ...(displayPath !== undefined && { path: visiblePath(displayPath) }),
      ...(displayFolder !== undefined && { cwd: visiblePath(displayFolder) }),
    };
  }
  return (details.kind === 'file-write' || details.kind === 'tool') &&
    details.displayPath !== undefined &&
    isAbsolute(details.displayPath)
    ? { ...details, path: details.displayPath }
    : details;
}

function cardOf(
  presentation: CoreApprovalPendingPresentation,
): PendingApprovalPresentation | null {
  const { suggestedTarget, provider, secretInput, details, ...rest } =
    presentation;
  if (secretInput !== undefined || !isAgentProviderType(provider)) return null;
  const target = cardTargetOf(suggestedTarget);
  return {
    ...rest,
    details: withWholePath(details),
    provider,
    ...(target && { suggestedTarget: target }),
  };
}

function isBridgeWindow({ webContents }: SendableBrowserWindow): boolean {
  return (
    'id' in webContents &&
    typeof webContents.id === 'number' &&
    isRemoteBridgeSender({ id: webContents.id })
  );
}

export function createDaemonRequestCards(
  options: DaemonRequestCardsOptions,
): DaemonRequestCards {
  const retryMinMs = options.retryMinMs ?? RETRY_MIN_MS;
  const isBridge = options.isBridge ?? isBridgeWindow;
  const windowOf = options.getWindowOfChat ?? options.getWindow;
  const presence = windowClientPresence(options.getWindow);
  const disposal = new AbortController();
  const watches = new Map<string, Watch>();
  const signals = new Map<
    string,
    { readonly key: string; readonly event: Card['event'] }
  >();
  const resume = new Map<string, DaemonChatActivityScope>();
  const endedDuringList = new Set<Set<string>>();
  let following = false;
  let windowAttached = false;
  let sweeping = false;
  let sweepAgain = false;
  let retryMs = retryMinMs;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  function localWindow(event: Card['event']): SendableBrowserWindow | null {
    const window = windowOf(event);
    return window === null ||
      window.isDestroyed() ||
      window.webContents.isDestroyed() ||
      isBridge(window)
      ? null
      : window;
  }

  function send(card: Card, requestId: string): boolean {
    const window = localWindow(card.event);
    if (window === null) return false;
    const request: ApprovalRequestEvent = {
      ...card.event,
      requestId,
      policyRevision: card.policyRevision,
    };
    if (isOutboundMessageBlocked(IPC_CHANNELS.approvalRequest, [request]))
      return false;
    const delivered = sendToWindow(
      window,
      IPC_CHANNELS.approvalRequest,
      request,
    );
    if (delivered) card.shownIn = window;
    return delivered;
  }

  function hide(requestId: string, { event, shownIn }: Card): void {
    const window = localWindow(event);
    sendToWindow(window, IPC_CHANNELS.approvalCancelled, { requestId });
    if (shownIn !== null && shownIn !== window)
      sendToWindow(shownIn, IPC_CHANNELS.approvalCancelled, { requestId });
  }

  function drop(watch: Watch, requestId: string): void {
    const card = watch.cards.get(requestId);
    if (!card) return;
    watch.cards.delete(requestId);
    markApprovalSettled(requestId);
    hide(requestId, card);
  }

  function raise(key: string, requestId: string, event: Card['event']): void {
    if (signals.has(requestId)) return;
    signals.set(requestId, { key, event });
    getAttentionTracker().mark({
      projectId: event.projectId,
      worktreeId: event.worktreeId,
      chatId: event.chatId,
      state: 'needs_input',
      reason: 'tool_approval',
      sourceId: `approval:${requestId}`,
      detail: event.title,
    });
  }

  function lower(requestId: string): void {
    const signal = signals.get(requestId);
    if (!signal) return;
    signals.delete(requestId);
    const { projectId, worktreeId, chatId } = signal.event;
    getAttentionTracker().clear(
      projectId,
      worktreeId,
      chatId,
      `approval:${requestId}`,
    );
  }

  const waitsIn = (key: string): boolean =>
    Array.from(signals.values()).some((signal) => signal.key === key);

  function show(
    watch: Watch,
    host: ApprovalPendingHost,
    item: DaemonHeldApproval,
  ): void {
    const { requestId, policyRevision } = item;
    if (isApprovalOpenedByMain(requestId)) return;
    const shown = watch.cards.get(requestId);
    if (shown !== undefined) {
      if (shown.policyRevision >= policyRevision) return;
      shown.policyRevision = policyRevision;
      markApprovalDelivered(requestId, policyRevision, send(shown, requestId));
      return;
    }
    const event = cardOf(item.presentation);
    if (event === null) return;
    const card: Card = { event, policyRevision, shownIn: null };
    watch.cards.set(requestId, card);
    registerPendingApproval({
      requestId,
      sessionKey: `daemon-request:${randomUUID()}`,
      presentation: event,
      getWindow: () => windowOf(event),
      localWindowOnly: false,
      revalidate: () => Promise.resolve('prompt'),
      redeliver: () => send(card, requestId),
      host,
      abort: new AbortController(),
      openedByDaemon: true,
      ...(item.presentation.suggestedTarget && {
        offeredTarget: item.presentation.suggestedTarget,
      }),
    });
    markApprovalDelivered(requestId, policyRevision, send(card, requestId));
    raise(keyOf(watch.scope), requestId, event);
  }

  function showInWindow(): void {
    for (const watch of watches.values())
      for (const [requestId, card] of watch.cards)
        if (card.shownIn === null || card.shownIn !== localWindow(card.event))
          markApprovalDelivered(
            requestId,
            card.policyRevision,
            send(card, requestId),
          );
  }

  function windowClosed(): void {
    for (const watch of watches.values())
      for (const [requestId, card] of watch.cards) {
        if (card.shownIn !== null && card.shownIn === localWindow(card.event))
          continue;
        const shown = card.shownIn !== null;
        card.shownIn = null;
        markApprovalDelivered(requestId, card.policyRevision, false);
        if (shown) hide(requestId, card);
      }
  }

  function end(watch: Watch): void {
    if (watch.ended) return;
    watch.ended = true;
    const key = keyOf(watch.scope);
    if (watches.get(key) === watch) watches.delete(key);
    for (const requestId of Array.from(watch.cards.keys()))
      drop(watch, requestId);
    watch.close?.();
  }

  function lost(watch: Watch): void {
    if (watch.ended) return;
    resume.set(keyOf(watch.scope), watch.scope);
    end(watch);
    scheduleSweep();
  }

  async function lowerEnded(
    watch: Watch,
    host: ApprovalPendingHost,
  ): Promise<void> {
    const key = keyOf(watch.scope);
    if (!waitsIn(key)) return;
    const shown = Array.from(watch.cards.keys());
    const { pending } = await host.list({ ...watch.scope, chatId: null });
    if (watch.ended) return;
    const held = new Set(pending.map(({ requestId }) => requestId));
    for (const requestId of shown)
      if (!held.has(requestId)) drop(watch, requestId);
    for (const [requestId, signal] of Array.from(signals))
      if (
        signal.key === key &&
        !held.has(requestId) &&
        !watch.cards.has(requestId)
      )
        lower(requestId);
  }

  async function open(watch: Watch): Promise<void> {
    try {
      const host = await selectApprovalPendingHost();
      if (watch.ended) return;
      if (host.kind !== 'daemon') {
        lost(watch);
        return;
      }
      const close = await host.openEvents({
        ...watch.scope,
        chatId: null,
        onEvent: (item) => {
          if (watch.ended) return;
          if (item.kind === 'deliver') {
            show(watch, host, item);
            return;
          }
          for (const ended of endedDuringList) ended.add(item.requestId);
          drop(watch, item.requestId);
          lower(item.requestId);
        },
        onEnd: () => lost(watch),
      });
      if (watch.ended) {
        close();
        return;
      }
      watch.close = close;
      await lowerEnded(watch, host);
    } catch {
      lost(watch);
    }
  }

  function follow(scope: DaemonChatActivityScope): Watch | null {
    const key = keyOf(scope);
    const existing = watches.get(key);
    if (existing) {
      watches.delete(key);
      watches.set(key, existing);
      return existing;
    }
    if (watches.size >= MAX_WATCHED_SCOPES) {
      const idle = Array.from(watches.values()).find(
        (watch) => watch.cards.size === 0 && !waitsIn(keyOf(watch.scope)),
      );
      if (!idle) return null;
      end(idle);
    }
    const watch: Watch = {
      scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
      cards: new Map(),
      ended: false,
      close: null,
    };
    watches.set(key, watch);
    void open(watch);
    return watch;
  }

  async function listed(
    host: ApprovalPendingHost,
    read: ReadHeld,
  ): Promise<readonly DaemonHeldApproval[] | null> {
    const ended = new Set<string>();
    endedDuringList.add(ended);
    try {
      const held = await read();
      if (held === null || disposal.signal.aborted) return held;
      for (const item of held) {
        const { requestId, presentation } = item;
        if (ended.has(requestId) || isApprovalOpenedByMain(requestId)) continue;
        const watch = follow(presentation);
        if (watch !== null) show(watch, host, item);
      }
      return held;
    } finally {
      endedDuringList.delete(ended);
    }
  }

  async function sweep(): Promise<void> {
    const host = await selectApprovalPendingHost();
    if (host.kind !== 'daemon')
      throw new Error('The approval broker is not on the daemon.');
    for (const [key, scope] of Array.from(resume)) {
      resume.delete(key);
      follow(scope);
    }
    if (!windowAttached) return;
    const held = await listed(host, () =>
      host.listEvery({ forPairedDevice: false }),
    );
    if (held !== null) return;
    const scopes = Array.from(await options.listScopes());
    const next = async (): Promise<void> => {
      for (
        let scope = scopes.pop();
        scope !== undefined && windowAttached;
        scope = scopes.pop()
      ) {
        if (watches.has(keyOf(scope))) continue;
        const { pending } = await host.list({
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: null,
        });
        if (
          windowAttached &&
          pending.some(({ requestId }) => !isApprovalOpenedByMain(requestId))
        )
          follow(scope);
      }
    };
    await Promise.all(Array.from({ length: LIST_CONCURRENCY }, next));
  }

  async function runSweep(): Promise<void> {
    if (disposal.signal.aborted) return;
    if (!windowAttached && resume.size === 0) return;
    if (sweeping) {
      sweepAgain = true;
      return;
    }
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    sweeping = true;
    try {
      await sweep();
      retryMs = retryMinMs;
    } catch {
      scheduleSweep();
    } finally {
      sweeping = false;
    }
    if (sweepAgain) {
      sweepAgain = false;
      void runSweep();
    }
  }

  function scheduleSweep(): void {
    if (retryTimer !== null || disposal.signal.aborted) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runSweep();
    }, retryMs);
    retryTimer.unref();
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  }

  async function followWindow(): Promise<void> {
    const { signal } = disposal;
    while (!signal.aborted) {
      await presence.whenAttached(signal);
      if (signal.aborted) return;
      windowAttached = true;
      showInWindow();
      void runSweep();
      await presence.whenDetached(signal);
      windowAttached = false;
      windowClosed();
    }
  }

  function start(): boolean {
    if (following || disposal.signal.aborted) return false;
    following = true;
    void followWindow();
    return true;
  }

  return {
    connected: (): void => {
      if (!start()) void runSweep();
    },
    changed: (scope): void => {
      if (disposal.signal.aborted) return;
      start();
      if (retryTimer !== null) resume.set(keyOf(scope), scope);
      else follow(scope);
    },
    listed,
    dispose: (): void => {
      disposal.abort();
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      windowAttached = false;
      for (const watch of Array.from(watches.values())) end(watch);
      for (const requestId of Array.from(signals.keys())) lower(requestId);
      resume.clear();
    },
  };
}

const LIST_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-daemon-request-cards',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.workspace.read', 'core.worktree.read'],
};

async function listWorktreeScopes(): Promise<DaemonChatActivityScope[]> {
  const runtime = getDesktopCanopyRuntime();
  const projectIds: string[] = [];
  let cursor: string | null = null;
  do {
    const page: {
      items: readonly { workspaceId: string }[];
      nextCursor: string | null;
    } = await runtime.query(
      'core.workspace.list',
      { pageSize: 100, ...(cursor !== null && { cursor }) },
      { caller: LIST_CALLER },
    );
    projectIds.push(...page.items.map((item) => item.workspaceId));
    cursor = page.nextCursor;
  } while (cursor !== null);

  const scopes: DaemonChatActivityScope[] = [];
  for (const projectId of projectIds) {
    const worktreeIds = new Set([COWORK_HOME_WORKTREE_ID]);
    try {
      let next: string | null = null;
      do {
        const page: {
          items: readonly { worktreeId: string }[];
          nextCursor: string | null;
        } = await runtime.query(
          'core.worktree.list',
          {
            scope: { workspaceId: projectId },
            pageSize: 500,
            ...(next !== null && { cursor: next }),
          },
          { caller: LIST_CALLER },
        );
        for (const item of page.items) worktreeIds.add(item.worktreeId);
        next = page.nextCursor;
      } while (next !== null);
    } catch {}
    for (const worktreeId of worktreeIds)
      scopes.push({ projectId, worktreeId });
  }
  return scopes;
}

let installed: DaemonRequestCards | null = null;

export function installDaemonRequestCards(): DaemonRequestCards {
  if (installed) return installed;
  installed = createDaemonRequestCards({
    getWindow: getMainWindow,
    getWindowOfChat,
    listScopes: listWorktreeScopes,
  });
  setDaemonChatActivityListener(installed);
  return installed;
}
