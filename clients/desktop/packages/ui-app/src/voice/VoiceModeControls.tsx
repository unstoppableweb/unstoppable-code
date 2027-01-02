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

export function voiceModeComposerKey(target: VoiceChatTarget | null): string {
  return target === null
    ? 'home'
    : JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

interface FocusSlot {
  current: HTMLElement | null;
}

export interface ComposerVoiceMode {
  readonly client: VoiceModeClient;
  readonly composer: VoiceModeComposer;
  readonly active: boolean;
  readonly snapshot: VoiceModeSnapshot;
  readonly failure: string | null;
  readonly button: FocusSlot;
}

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

export function ComposerVoiceModeButton({
  voiceMode,
  disabled = false,
  primary = false,
  tapTarget,
}: {
  readonly voiceMode: ComposerVoiceMode;
  readonly disabled?: boolean;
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

export interface VoiceModeViewHostValue {
  readonly element: HTMLElement | null;
  readonly title?: string | null;
  readonly computerName?: string | null;
  readonly renderProductMark?: (size: number) => ReactNode;
}

const VoiceModeViewHostContext = createContext<VoiceModeViewHostValue | null>(
  null,
);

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

export type VoiceModePresentation = 'view' | 'bar';

export const VOICE_MODE_VIEW_BELOW_PX = 640;
export const VOICE_MODE_BAR_FROM_PX = 672;

export function nextVoiceModePresentation(
  previous: VoiceModePresentation | null,
  width: number,
): VoiceModePresentation {
  if (width < VOICE_MODE_VIEW_BELOW_PX) return 'view';
  if (width >= VOICE_MODE_BAR_FROM_PX) return 'bar';
  return previous ?? 'bar';
}

export function useVoiceModePresentation(
  hostElement: HTMLElement | null,
  active: boolean,
): {
  readonly presentation: VoiceModePresentation;
  readonly wantsView: boolean;
  readonly expanded: boolean;
  readonly choose: (presentation: VoiceModePresentation) => void;
} {
  const [measured, setMeasured] = useState<VoiceModePresentation | null>(null);
  const [chosen, setChosen] = useState<VoiceModePresentation | null>(null);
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

export function useVoiceModeIdentity(
  target: VoiceChatTarget | null,
  renderProductMark?: (size: number) => ReactNode,
): VoiceModeIdentity {
  const botId = target === null ? null : botIdForProjectId(target.projectId);
  const identity = useBotIdentity(botId ?? undefined);
  const product = {
    kind: 'product',
    ...(renderProductMark ? { renderMark: renderProductMark } : {}),
  } as const;
  if (identity === null) return product;
  return {
    kind: 'bot',
    glyph: identity.glyph,
    botId: identity.botId,
    ...(botId === APP_ADVISOR_BOT_ID ? { unset: product } : {}),
  };
}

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
  const owner = useVoiceModeViewClaim(
    client,
    composer.key,
    active && wantsView,
    expanded,
  );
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
