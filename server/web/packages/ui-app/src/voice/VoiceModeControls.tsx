'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  IDLE_VOICE_MODE_SNAPSHOT,
  type VoiceModeClient,
  type VoiceModeComposer,
  type VoiceModeSnapshot,
} from '@canopy/app-core/client';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import {
  Notice,
  NoticeButton,
  VoiceModeBar,
  VoiceModeButton,
  VoiceModeView,
  useBotIdentity,
  useOverlayEscape,
  type ComposerSendButtonTapTarget,
  type VoiceModeIdentity,
  type VoiceModeRowPhase,
} from '@canopy/ui-shared/components';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';

const noSubscription = (): (() => void) => () => undefined;

/** The composer key voice mode uses for a chat. */
export function voiceModeComposerKey(target: VoiceChatTarget | null): string {
  return target === null
    ? 'home'
    : JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

/** A focusable element slot that its owner fills through a callback ref. */
interface FocusSlot {
  current: HTMLElement | null;
}

/** Voice mode's state, as one composer sees it. */
export interface ComposerVoiceMode {
  readonly client: VoiceModeClient;
  readonly composer: VoiceModeComposer;
  /** Voice mode runs in this composer now. */
  readonly active: boolean;
  readonly snapshot: VoiceModeSnapshot;
  /** Why voice mode last ended early here, or null. */
  readonly failure: string | null;
  /**
   * The composer's voice mode button, where focus returns when the voice
   * view closes with the call.
   */
  readonly button: FocusSlot;
}

/**
 * The host's voice mode while it offers it in a composer for `target`, or
 * null: a host without the `voiceMode` capability, one that doesn't offer it
 * there now (its flag is off, or the chat's computer can't take a call), or
 * a composer that doesn't offer it (`offered`: false). Follows the host as
 * that changes.
 */
function useOfferedVoiceMode(
  target: VoiceChatTarget | null,
  offered: boolean,
): VoiceModeClient | null {
  const canopy = useOptionalCanopyClient();
  const client =
    canopy?.capabilities.voiceMode === true ? (canopy.voiceMode ?? null) : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      client ? client.subscribeOffers(listener) : noSubscription(),
    [client],
  );
  const offers = useSyncExternalStore(
    subscribe,
    () => offered && client?.offers(target) === true,
    () => false,
  );
  return offers ? client : null;
}

/**
 * Voice mode for one composer (CAN-8468), or null where the host doesn't
 * offer it (see `useOfferedVoiceMode`) or the composer doesn't
 * (`offered`: false).
 * `target` is the composer's chat, or null on Home. Keeps the composer's
 * session alive while it shows, and ends it on Esc.
 */
export function useComposerVoiceMode(
  target: VoiceChatTarget | null,
  offered = true,
): ComposerVoiceMode | null {
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  const composer = useMemo<VoiceModeComposer>(() => {
    const chat =
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
        ? null
        : { projectId, worktreeId, chatId };
    return { key: voiceModeComposerKey(chat), target: chat };
  }, [projectId, worktreeId, chatId]);
  const client = useOfferedVoiceMode(composer.target, offered);
  const subscribe = useCallback(
    (listener: () => void) =>
      client ? client.subscribe(listener) : noSubscription(),
    [client],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => client?.snapshot() ?? IDLE_VOICE_MODE_SNAPSHOT,
    () => IDLE_VOICE_MODE_SNAPSHOT,
  );
  useEffect(
    () => (client ? client.attach(composer) : undefined),
    [client, composer],
  );
  const [button] = useState<FocusSlot>(() => ({ current: null }));
  const active = client !== null && snapshot.key === composer.key;
  // Esc ends voice mode from anywhere in the window. It joins the shared
  // Escape stack on the page layer, below any dialog, sheet or drawer, so
  // those still take Esc first; and Esc-Esc cancelling the chat's turn waits
  // until voice mode has ended. Like any page-level Escape, starting or
  // stopping voice mode counts as an Escape-stack change for surfaces that
  // watch it.
  useOverlayEscape(active, () => client?.stop(), undefined, {
    layer: 'page',
  });
  if (client === null) return null;
  return {
    client,
    composer,
    active,
    snapshot,
    failure: snapshot.failureKey === composer.key ? snapshot.failure : null,
    button,
  };
}

/**
 * The voice mode button beside the dictation microphone, for one composer:
 * starts voice mode there, or ends it. Why it last ended early shows in
 * {@link ComposerVoiceModeFailure} above the composer, so the button keeps
 * its normal look.
 */
export function ComposerVoiceModeButton({
  voiceMode,
  disabled = false,
  primary = false,
  tapTarget,
}: {
  readonly voiceMode: ComposerVoiceMode;
  readonly disabled?: boolean;
  /** Takes Send's place and look while the draft is empty. */
  readonly primary?: boolean;
  readonly tapTarget?: ComposerSendButtonTapTarget;
}): JSX.Element {
  const { client, composer, active, button } = voiceMode;
  const buttonRef = useCallback(
    (node: HTMLButtonElement | null): void => {
      if (node) button.current = node;
      else if (button.current !== null && !button.current.isConnected)
        button.current = null;
    },
    [button],
  );
  return (
    <VoiceModeButton
      active={active}
      disabled={disabled}
      primary={primary}
      buttonRef={buttonRef}
      {...(tapTarget ? { tapTarget } : {})}
      onToggle={() => {
        if (active) client.stop();
        else client.start(composer);
      }}
    />
  );
}

/**
 * Why voice mode last ended early in this composer, as a notice above it,
 * with Try again and a dismiss. Only the composer whose chat the failed
 * call was for shows it.
 */
export function ComposerVoiceModeFailure({
  voiceMode,
}: {
  readonly voiceMode: ComposerVoiceMode | null;
}): JSX.Element | null {
  if (voiceMode === null || voiceMode.failure === null) return null;
  const { client, composer } = voiceMode;
  return (
    <Notice
      intent="destructive"
      errorSource="voice-mode"
      composerRank="voice-mode-failed"
      data-testid="voice-mode-failure"
      title="Voice mode stopped"
      onDismiss={() => client.dismissFailure()}
      dismissTestId="voice-mode-failure-dismiss"
      actions={
        <NoticeButton
          variant="primary"
          data-testid="voice-mode-failure-retry"
          onClick={() => {
            // A start already on its way clears the failure itself.
            if (client.snapshot().key !== null) return;
            client.start(composer);
          }}
        >
          Try again
        </NoticeButton>
      }
    >
      {voiceMode.failure}
    </Notice>
  );
}

/** What a host panel gives the voice view it covers. */
export interface VoiceModeViewHostValue {
  /**
   * The panel the view covers: positioned, and not the scroll container.
   * Null until it mounts; the view then covers the window.
   */
  readonly element: HTMLElement | null;
  /** The chat's title, for the view's header; none on Home. */
  readonly title?: string | null;
  /** The computer the call connects to; none for this computer. */
  readonly computerName?: string | null;
  /** Draws the active brand's mark at `size` px, for chats with no Bot. */
  readonly renderProductMark?: (size: number) => ReactNode;
}

const VoiceModeViewHostContext = createContext<VoiceModeViewHostValue | null>(
  null,
);

/**
 * Names the panel a composer's voice view covers (the chat pane, or Home's
 * main pane), so the view never covers the sidebar and can't be trapped by
 * a transformed ancestor. Without one the view covers the window. The view
 * stacks above the panel's own content and below dialogs, toasts and
 * menus, which portal outside it.
 */
export function VoiceModeViewHost({
  children,
  element,
  title,
  computerName,
  renderProductMark,
}: VoiceModeViewHostValue & { readonly children: ReactNode }): JSX.Element {
  const value = useMemo<VoiceModeViewHostValue>(
    () => ({ element, title, computerName, renderProductMark }),
    [element, title, computerName, renderProductMark],
  );
  return (
    <VoiceModeViewHostContext.Provider value={value}>
      {children}
    </VoiceModeViewHostContext.Provider>
  );
}

/** How a running voice mode shows: covering the chat, or as a bar. */
export type VoiceModePresentation = 'view' | 'bar';

/** Below this host width voice mode opens its view. */
export const VOICE_MODE_VIEW_BELOW_PX = 640;
/** From this width it shows the bar; between the two it keeps the last. */
export const VOICE_MODE_BAR_FROM_PX = 672;

/**
 * The presentation for a host `width`, given the last one (null before the
 * first measurement). Inside the band between the thresholds the last one
 * holds, so a width that wobbles there never flips it; a first measurement
 * there starts as the bar.
 */
export function nextVoiceModePresentation(
  previous: VoiceModePresentation | null,
  width: number,
): VoiceModePresentation {
  if (width < VOICE_MODE_VIEW_BELOW_PX) return 'view';
  if (width >= VOICE_MODE_BAR_FROM_PX) return 'bar';
  return previous ?? 'bar';
}

/**
 * Whether a running voice mode shows its view or its bar, from the width of
 * the panel the view would cover (or the window, without one), measured
 * before the first paint so a phone never flashes the bar. Expand and
 * Minimize (`choose`) override the width until the call ends, through
 * resizes and rotation. The width decides alone, never the host's identity:
 * a narrow desktop chat pane opens the view too.
 */
export function useVoiceModePresentation(
  hostElement: HTMLElement | null,
  active: boolean,
): {
  readonly presentation: VoiceModePresentation;
  /** Narrow enough for the view, or expanded; Minimize doesn't clear it. */
  readonly wantsView: boolean;
  /** Expand was pressed here, so this mount takes the view. */
  readonly expanded: boolean;
  readonly choose: (presentation: VoiceModePresentation) => void;
} {
  const [measured, setMeasured] = useState<VoiceModePresentation | null>(null);
  const [chosen, setChosen] = useState<VoiceModePresentation | null>(null);
  // A new call starts from the width again.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (!active) {
      setMeasured(null);
      setChosen(null);
    }
  }
  useLayoutEffect(() => {
    if (!active) return undefined;
    const update = (width: number): void => {
      if (width <= 0) return;
      setMeasured((previous) => nextVoiceModePresentation(previous, width));
    };
    if (hostElement === null) {
      const measureWindow = (): void => update(window.innerWidth);
      measureWindow();
      window.addEventListener('resize', measureWindow);
      return (): void => window.removeEventListener('resize', measureWindow);
    }
    update(hostElement.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(hostElement);
    return (): void => observer.disconnect();
  }, [hostElement, active]);
  return {
    presentation: chosen ?? measured ?? 'bar',
    wantsView: measured === 'view' || chosen === 'view',
    expanded: chosen === 'view',
    choose: setChosen,
  };
}

/**
 * Who voice mode in `target` talks to: the chat's Bot glyph, or the
 * product mark on Home, in a chat without a Bot, or for a Bot the host
 * can't name. The Orchestrator's default glyph falls back to the product
 * mark, as `OrchestratorGlyph` falls back to the surface's own mark.
 */
export function useVoiceModeIdentity(
  target: VoiceChatTarget | null,
  renderProductMark?: (size: number) => ReactNode,
): VoiceModeIdentity {
  const botId = target === null ? null : botIdForProjectId(target.projectId);
  const identity = useBotIdentity(botId ?? undefined);
  if (
    identity === null ||
    (botId === APP_ADVISOR_BOT_ID && identity.glyph.kind === 'default')
  ) {
    return renderProductMark
      ? { kind: 'product', renderMark: renderProductMark }
      : { kind: 'product' };
  }
  return { kind: 'bot', glyph: identity.glyph };
}

// Which composer shows the view for a chat mounted twice (web has two chat
// panel mounts): the first to claim it, per client and composer key.
const viewClaims = new WeakMap<VoiceModeClient, Map<string, symbol[]>>();
const claimListeners = new Set<() => void>();
let claimVersion = 0;

function notifyClaims(): void {
  claimVersion += 1;
  for (const listener of Array.from(claimListeners)) listener();
}

function subscribeClaims(listener: () => void): () => void {
  claimListeners.add(listener);
  return (): void => {
    claimListeners.delete(listener);
  };
}

function readClaimVersion(): number {
  return claimVersion;
}

/**
 * Whether this composer owns the voice view for its chat. Becoming
 * `preferred` (an explicit Expand) moves its claim to the front, so the
 * view moves to that mount; turning `preferred` off later leaves the
 * claim's place unchanged.
 */
function useVoiceModeViewClaim(
  client: VoiceModeClient,
  key: string,
  active: boolean,
  preferred: boolean,
): boolean {
  const [token] = useState(() => Symbol('voice-mode-view'));
  useSyncExternalStore(subscribeClaims, readClaimVersion, readClaimVersion);
  useLayoutEffect(() => {
    if (!active) return undefined;
    let byKey = viewClaims.get(client);
    if (!byKey) {
      byKey = new Map();
      viewClaims.set(client, byKey);
    }
    byKey.set(key, [...(byKey.get(key) ?? []), token]);
    notifyClaims();
    return (): void => {
      const claims = viewClaims.get(client);
      const rest = (claims?.get(key) ?? []).filter((claim) => claim !== token);
      if (rest.length === 0) claims?.delete(key);
      else claims?.set(key, rest);
      notifyClaims();
    };
  }, [client, key, active, token]);
  useLayoutEffect(() => {
    if (!active || !preferred) return;
    const claims = viewClaims.get(client);
    const current = claims?.get(key) ?? [];
    if (current[0] === token || !current.includes(token)) return;
    claims?.set(key, [token, ...current.filter((claim) => claim !== token)]);
    notifyClaims();
  }, [client, key, active, preferred, token]);
  return viewClaims.get(client)?.get(key)?.[0] === token;
}

/**
 * The view in its host panel (or, without one, in the page's body, so it
 * covers the window), as a labelled modal region: focus moves into it as
 * it opens, what it covers is inert while it shows, and focus returns as it
 * closes (`onClosed`).
 */
function VoiceModeViewPortal({
  host,
  onClosed,
  children,
}: {
  readonly host: HTMLElement | null;
  readonly onClosed: () => void;
  readonly children: (ref: (node: HTMLDivElement | null) => void) => ReactNode;
}): JSX.Element | null {
  const [view, setView] = useState<HTMLDivElement | null>(null);
  const closed = useRef(onClosed);
  useEffect(() => {
    closed.current = onClosed;
  }, [onClosed]);
  const target =
    host ?? (typeof document === 'undefined' ? null : document.body);
  useEffect(() => {
    if (view === null || target === null) return undefined;
    const covered: Element[] = [];
    const cover = (element: Element): void => {
      if (element.contains(view) || element.hasAttribute('inert')) return;
      element.setAttribute('inert', '');
      covered.push(element);
    };
    for (const child of Array.from(target.children)) cover(child);
    // Inside a host panel, content it adds later is covered too. Over the
    // window, a dialog opened later stays usable above the view.
    const observer =
      host !== null && typeof MutationObserver !== 'undefined'
        ? new MutationObserver((records) => {
            for (const record of records) {
              for (const node of Array.from(record.addedNodes)) {
                if (node instanceof Element && node.parentElement === target)
                  cover(node);
              }
            }
          })
        : null;
    observer?.observe(target, { childList: true });
    view.focus({ preventScroll: true });
    return (): void => {
      observer?.disconnect();
      for (const element of covered) element.removeAttribute('inert');
      closed.current();
    };
  }, [view, host, target]);
  if (target === null) return null;
  return createPortal(children(setView), target);
}

/**
 * Voice mode in a composer while it runs there (CAN-8468): its view over
 * the chat in a narrow panel (or after Expand), otherwise its bar in the
 * composer. If the same chat shows in two composers, only one shows the
 * view; the other shows the bar. Renders nothing while voice mode is off
 * here.
 *
 * `promptKey` names the prompt that waits on the person in this composer
 * now (a tool approval, a question, a plan to approve), or null. The view
 * would cover it, so each new prompt minimizes the view to the bar.
 */
export function ComposerVoiceModeSurface({
  voiceMode,
  promptKey = null,
}: {
  readonly voiceMode: ComposerVoiceMode;
  readonly promptKey?: string | null;
}): JSX.Element | null {
  const host = useContext(VoiceModeViewHostContext);
  const hostElement = host?.element ?? null;
  const { client, composer, active, snapshot, button } = voiceMode;
  const { presentation, wantsView, expanded, choose } =
    useVoiceModePresentation(hostElement, active);
  // Only a mount narrow enough for the view (or expanded) claims it, so a
  // wide or hidden mount of the same chat never keeps it from a narrow one.
  // Expand moves the view here. Minimize in a narrow mount keeps its claim,
  // so the view doesn't jump to another mount; Minimize in a wide mount
  // that was expanded drops the claim, handing the view back to a narrow
  // mount of the same chat if one wants it.
  const owner = useVoiceModeViewClaim(
    client,
    composer.key,
    active && wantsView,
    expanded,
  );
  // Tracked only during a call, so a prompt already waiting when the call
  // starts opens it as the bar too. Expand still shows the view after.
  const callPromptKey = active ? promptKey : null;
  const [seenPromptKey, setSeenPromptKey] = useState<string | null>(null);
  if (seenPromptKey !== callPromptKey) {
    setSeenPromptKey(callPromptKey);
    if (callPromptKey !== null) choose('bar');
  }
  const identity = useVoiceModeIdentity(
    composer.target,
    host?.renderProductMark,
  );
  const readLevel = useCallback(() => client.level(), [client]);
  const readOutputLevel = useCallback(() => client.outputLevel(), [client]);
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  const [expand] = useState<FocusSlot>(() => ({ current: null }));
  const expandRef = useCallback(
    (node: HTMLButtonElement | null): void => {
      expand.current = node;
    },
    [expand],
  );
  // Focus goes back where the person was: the bar's Expand while the call
  // goes on, the voice mode button once it has ended (or failed).
  const returnFocus = useCallback((): void => {
    const next =
      client.snapshot().key === composer.key ? expand.current : button.current;
    if (next?.isConnected) next.focus({ preventScroll: true });
  }, [client, composer.key, expand, button]);
  if (!active) return null;
  const phase: VoiceModeRowPhase =
    snapshot.phase === 'idle' ? 'listening' : snapshot.phase;
  const proposal = snapshot.proposal;
  if (presentation === 'view' && owner) {
    return (
      <VoiceModeViewPortal host={hostElement} onClosed={returnFocus}>
        {(ref) => (
          <VoiceModeView
            ref={ref}
            phase={phase}
            percent={snapshot.percent}
            agentText={snapshot.agentText}
            liveText={snapshot.liveText}
            startedAt={snapshot.startedAt}
            title={host?.title ?? null}
            computerName={host?.computerName ?? null}
            identity={identity}
            proposal={
              proposal === null
                ? null
                : {
                    title: proposal.title,
                    ...(proposal.request === undefined
                      ? {}
                      : { request: proposal.request }),
                  }
            }
            answering={proposal !== null && answeredId === proposal.handoffId}
            handoffWorking={snapshot.handoffWorking}
            readLevel={readLevel}
            readOutputLevel={readOutputLevel}
            onMutedChange={(muted) => client.setMuted(muted)}
            onEnd={() => client.stop()}
            onMinimize={() => choose('bar')}
            onAnswerProposal={(send) => {
              if (proposal === null) return;
              const { handoffId } = proposal;
              setAnsweredId(handoffId);
              // A refused tap (answered by voice, or an older computer)
              // leaves the card answerable again.
              void client.answerProposal(send).then((taken) => {
                if (!taken)
                  setAnsweredId((id) => (id === handoffId ? null : id));
              });
            }}
          />
        )}
      </VoiceModeViewPortal>
    );
  }
  return (
    <VoiceModeBar
      phase={phase}
      percent={snapshot.percent}
      liveText={snapshot.liveText}
      agentText={snapshot.agentText}
      startedAt={snapshot.startedAt}
      computerName={host?.computerName ?? null}
      proposal={proposal !== null}
      handoffWorking={snapshot.handoffWorking}
      identity={identity}
      readLevel={readLevel}
      expandButtonRef={expandRef}
      onMutedChange={(muted) => client.setMuted(muted)}
      onStop={() => client.stop()}
      onExpand={() => choose('view')}
    />
  );
}
