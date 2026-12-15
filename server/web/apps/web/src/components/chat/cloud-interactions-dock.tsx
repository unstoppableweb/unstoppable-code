'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import type {
  ApprovalPromptDecision,
  ApprovalPromptRequest,
} from '@canopy/protocol/approvals';
import {
  Notice,
  NoticeButton,
  ToolApprovalDock,
  type ToolApprovalDockDisplayed,
} from '@canopy/ui-shared/components';
import {
  canApprovalTakeFocus,
  trackKeystrokes,
  typedRecently,
} from '@canopy/ui-shared/lib/approval-focus-policy';
import {
  cloudInteractionStore,
  type CloudChatInteractionState,
  type CloudInteractionStore,
} from '@/lib/cloud-client/cloud-interaction-store';
import {
  MAX_DENIAL_REASON,
  type CloudChatInteraction,
} from '@/lib/cloud/agent-interaction-wire';

/** How often a running chat re-reads what its agent waits on. */
export const CLOUD_INTERACTION_POLL_MS = 5_000;

/** Reads at a turn's end, until one succeeds, while a card remains. */
export const CLOUD_INTERACTION_CLEANUP_ATTEMPTS = 3;

export interface CloudInteractionsDockProps {
  readonly chatId: string;
  readonly store?: CloudInteractionStore;
  /** Stops the chat's turn, as the composer's Stop does ("Deny and stop"). */
  readonly onStopTurn?: () => Promise<unknown>;
}

type CloudApproval = Extract<CloudChatInteraction, { kind: 'approval' }>;

/** The composer editor beside the dock: the nearest one up the tree. */
function composerNear(host: HTMLElement | null): HTMLElement | null {
  for (let node = host; node; node = node.parentElement) {
    const editor = node.querySelector<HTMLElement>('[data-chat-textarea]');
    if (editor) return editor;
  }
  return null;
}

interface CloudApprovalDockProps {
  readonly chatId: string;
  readonly store: CloudInteractionStore;
  readonly state: CloudChatInteractionState;
  /** Whether an approval is the oldest interaction, so it shows now. */
  readonly active: boolean;
  readonly onStopTurn?: () => Promise<unknown>;
  readonly onDisplayedChange: (
    displayed: ToolApprovalDockDisplayed | null,
  ) => void;
}

/**
 * The desktop approval dock and card for a cloud chat (CAN-5653): count and
 * navigation, announcements, and focus as on desktop. Rules cannot be
 * remembered yet (REG-3121), so the scoped options stay hidden. "Deny and
 * stop" on a harness approval is one answer: Core denies the call and ends
 * the turn as Stop does (REG-3132). A tool-loop agent would drop that, so it
 * denies first, then stops the turn as Stop does.
 */
function CloudApprovalDock({
  chatId,
  store,
  state,
  active,
  onStopTurn,
  onDisplayedChange,
}: CloudApprovalDockProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const { interactions, hidden } = state;
  const approvals = useMemo(
    (): CloudApproval[] =>
      active
        ? interactions.filter(
            (item): item is CloudApproval =>
              item.kind === 'approval' && !hidden.includes(item.id),
          )
        : [],
    [active, interactions, hidden],
  );
  const pending = useMemo(
    (): ApprovalPromptRequest[] =>
      approvals.map((approval) => ({
        requestId: approval.id,
        title: approval.title,
        details: approval.details,
      })),
    [approvals],
  );
  const onRespond = useCallback(
    async (
      requestId: string,
      decision: ApprovalPromptDecision,
    ): Promise<void> => {
      const approved = decision.behavior === 'allow';
      const stop = !approved && decision.stopTurn === true;
      const interrupt =
        stop && approvals.some((a) => a.id === requestId && a.explainable);
      await store.respond(chatId, requestId, {
        kind: 'approval',
        approved,
        ...(!approved && decision.message ? { reason: decision.message } : {}),
        ...(interrupt ? { interrupt: true } : {}),
      });
      if (stop && !interrupt) await onStopTurn?.().catch(() => undefined);
    },
    [approvals, chatId, onStopTurn, store],
  );
  const canTakeFocus = useCallback((): boolean => {
    const composer = composerNear(hostRef.current);
    const doc = hostRef.current?.ownerDocument ?? document;
    return canApprovalTakeFocus({
      activeElement: doc.activeElement,
      body: doc.body,
      composerRoot: composer,
      composerDraftText: Array.from(
        composer?.querySelectorAll('[data-slate-string]') ?? [],
        (node) => node.textContent ?? '',
      ).join(''),
      composing: false,
      modalOpen: doc.querySelector('[aria-modal="true"]') !== null,
      typedRecently: typedRecently(doc),
    });
  }, []);
  // Times keystrokes from mount, so a card that shows right after a send
  // knows the person is already typing their follow-up.
  useEffect(() => {
    trackKeystrokes(hostRef.current?.ownerDocument ?? document);
  }, []);
  const focusComposer = useCallback((): void => {
    composerNear(hostRef.current)?.focus();
  }, []);

  // A send that got no decision may only go again as it was. A failed one
  // outranks a rejection, and holds the whole dock read-only: the dock does
  // not say which card is shown, so no other decision is offered meanwhile.
  const problemOf = (kind: 'failed' | 'rejected') =>
    approvals.flatMap((approval) => {
      const send = state.sends[approval.id];
      return send?.state === kind ? [{ id: approval.id, send }] : [];
    })[0];
  const problem = problemOf('failed') ?? problemOf('rejected');
  // A closed rejection stays hidden; a rejection of another decision shows.
  const [dismissedRejection, setDismissedRejection] = useState<string | null>(
    null,
  );
  // Only a harness agent takes a reason with its denial.
  const explainable = approvals.every((approval) => approval.explainable);
  return (
    <div ref={hostRef}>
      {problem?.send.state === 'failed' ? (
        <Notice
          intent="attention"
          title="Couldn't send your decision"
          actions={
            <NoticeButton
              variant="primary"
              onClick={(): void =>
                void store.respond(chatId, problem.id, problem.send.answer)
              }
              data-testid="tool-approval-retry"
            >
              Try again
            </NoticeButton>
          }
          data-testid="tool-approval-send-failed"
        >
          {null}
        </Notice>
      ) : problem?.send.state === 'rejected' &&
        problem.id !== dismissedRejection ? (
        <Notice
          intent="attention"
          title="Decision not accepted"
          data-testid="tool-approval-rejected"
          onDismiss={(): void => setDismissedRejection(problem.id)}
          dismissTestId="tool-approval-rejected-dismiss"
        >
          Reload the page or log in again, then decide again.
        </Notice>
      ) : null}
      <ToolApprovalDock
        chatKey={chatId}
        pending={pending}
        onRespond={onRespond}
        onDisplayedChange={onDisplayedChange}
        canTakeFocus={canTakeFocus}
        focusComposer={focusComposer}
        ruleScopes={false}
        denyReason={explainable}
        denyAndStop={explainable || onStopTurn !== undefined}
        reasonMaxLength={MAX_DENIAL_REASON}
        {...(!state.canApprove
          ? {
              readOnlyHint: state.canAnswerQuestions
                ? 'Log in to approve or deny this tool call.'
                : 'Only people who can send messages in this chat can approve or deny.',
            }
          : problem?.send.state === 'failed'
            ? // The store resends only the failed decision, so no other may be chosen.
              { readOnlyHint: 'Try again above to send your decision.' }
            : {})}
      />
    </div>
  );
}

/**
 * The tool approval a cloud chat's agent waits on (CAN-4162), above the
 * composer; a question asks in the composer itself (CAN-5652). Oldest first,
 * one at a time. Core's stream reports each one opening and settling
 * (CAN-5654), so a running turn reads once when its stream attaches and polls
 * only while the stream is detached or reconnecting, or until a failed read
 * succeeds. It reads once more when the turn ends, which supersedes any read
 * still in flight.
 */
export function CloudInteractionsDock({
  chatId,
  store = cloudInteractionStore,
  onStopTurn,
}: CloudInteractionsDockProps): JSX.Element | null {
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.get(chatId),
    () => null,
  );
  const { running, attached } = useSyncExternalStore(
    store.subscribe,
    () => store.activity(chatId),
    () => store.activity(chatId),
  );
  const stale = useSyncExternalStore(
    store.subscribe,
    () => store.stale(chatId),
    () => false,
  );
  // Only a running turn polls, so an idle chat's failed read is not retried.
  const pollStale = running && stale;
  // Bumped by a store reset, which drops reads in flight: read again.
  const epoch = useSyncExternalStore(store.subscribe, store.epoch, store.epoch);

  // The approval the dock shows, which the deferred notice speaks for.
  const [displayedId, setDisplayedId] = useState<string | null>(null);
  const onDisplayedChange = useCallback(
    (displayed: ToolApprovalDockDisplayed | null): void =>
      setDisplayedId(displayed?.request.requestId ?? null),
    [],
  );
  const wasRunning = useRef(false);
  // The chat that was stale, so switching chats never counts as recovery.
  const staleChat = useRef<string | null>(null);
  useEffect(() => {
    const recovered = staleChat.current === chatId && !pollStale;
    staleChat.current = pollStale ? chatId : null;
    const read = (): Promise<void> =>
      store.refresh(chatId).catch(() => undefined);
    // Agents ask only inside a running turn, so an idle chat reads nothing
    // unless it was never read, a turn just ended or a card is still showing.
    if (!running) {
      if (!attached) return undefined;
      const turnEnded = wasRunning.current;
      wasRunning.current = false;
      const current = store.get(chatId);
      if (current !== null && !turnEnded && !current.interactions.length)
        return undefined;
      let stopped = false;
      let retry: ReturnType<typeof setTimeout> | undefined;
      // A failed cleanup read is retried a few times while a card remains, so
      // a card from the ended turn cannot outlive a transient failure.
      const clean = async (attempt: number): Promise<void> => {
        const succeeded = await store.refresh(chatId).then(
          () => true,
          () => false,
        );
        if (
          !succeeded &&
          !stopped &&
          attempt < CLOUD_INTERACTION_CLEANUP_ATTEMPTS &&
          store.get(chatId)?.interactions.length
        )
          retry = setTimeout(
            () => void clean(attempt + 1),
            CLOUD_INTERACTION_POLL_MS,
          );
      };
      void clean(1);
      return (): void => {
        stopped = true;
        clearTimeout(retry);
      };
    }
    wasRunning.current = true;
    // A read just succeeded or the stream reopened: the fallback has ended.
    if (recovered && attached) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One read at a time: a read slower than the interval is never cut short.
    // A live stream reports every change, so polling is only its fallback.
    const poll = async (first: boolean): Promise<void> => {
      if (first || document.visibilityState === 'visible') await read();
      if (!stopped && (!attached || pollStale))
        timer = setTimeout(() => void poll(false), CLOUD_INTERACTION_POLL_MS);
    };
    void poll(true);
    return (): void => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [store, chatId, running, attached, pollStale, epoch]);

  if (state === null) return null;
  // Stop hides the chat's cards at once; Core settles them as cancelled.
  const current = state.interactions.find(
    (item) => !state.hidden.includes(item.id),
  );
  // An approval shows in the dock, which may still show another card than
  // `current`; a question shows in the composer as `current`.
  const shown =
    current?.kind === 'approval'
      ? state.interactions.find(
          (item) => item.id === displayedId && !state.hidden.includes(item.id),
        )
      : current;
  // Mounted while empty, as on desktop, so it sees each arrival (focus and
  // announcement) and the last answer (focus back to the composer). A
  // question asks in the composer instead (useCloudComposerQuestion).
  return (
    <>
      <CloudApprovalDock
        chatId={chatId}
        store={store}
        state={state}
        active={current?.kind === 'approval'}
        onDisplayedChange={onDisplayedChange}
        {...(onStopTurn === undefined ? {} : { onStopTurn })}
      />
      {current === undefined && state.alreadyAnswered ? (
        <Notice
          intent="neutral"
          onDismiss={(): void => store.clearAlreadyAnswered(chatId)}
          data-testid="cloud-interaction-already-answered"
        >
          This was already answered.
        </Notice>
      ) : null}
      {/* Core deferred the shown card past its turn, so an answer resumes
        the chat (REG-3134); only someone who can answer it is told. An
        answer during the turn's wrap-up queues the resume, so the line
        stays true; Deny and stop resumes nothing, as its label says. */}
      {shown?.deferredAt != null &&
      !running &&
      (shown.kind === 'approval'
        ? state.canApprove
        : shown.kind === 'question' && state.canAnswerQuestions) ? (
        <Notice intent="neutral" data-testid="cloud-interaction-deferred">
          {shown.kind === 'approval'
            ? 'The chat continues when you allow or deny.'
            : 'The chat continues when you answer.'}
        </Notice>
      ) : null}
    </>
  );
}
