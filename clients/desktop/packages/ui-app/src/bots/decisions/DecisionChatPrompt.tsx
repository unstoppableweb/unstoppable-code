'use client';

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type MouseEvent,
} from 'react';
import type { BotsClient } from '@canopy/app-core';
import type {
  BotDecisionAnswer,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import {
  OverlayScrollArea,
  Stack,
  StatusAnnouncer,
  type StatusAnnouncement,
} from '@canopy/ui-shared/components';
import {
  PANEL_CONTENT_ADOPTED_EVENT,
  PANEL_CONTENT_HOST_ATTRIBUTE,
} from '@canopy/ui-shared/panels';
import { DECISIONS_COPY } from './decisions-copy';
import {
  draftFor,
  useDecisionDrafts,
  type DecisionDraft,
} from './decision-drafts';
import {
  approveChangesAnswer,
  approveRecommendedAnswer,
  decisionBelongsToChat,
  groupOpenDecisions,
  holdAnswer,
  latestAnswer,
  snoozeAnswer,
  snoozeUntil,
  type DecisionChat,
} from './decisions-model';
import {
  decisionsStoreFor,
  projectDecisions,
  useDecisionClock,
  useDecisionsSnapshot,
  type DecisionsSnapshot,
  type DecisionsStore,
} from './decisions-store';
import { DecisionPromptCard } from './DecisionPromptCard';
import {
  DecisionResultRow,
  resultProblem,
  resultTitle,
  type DecisionResult,
} from './DecisionResultRow';
import { dropRepeatedClick } from './DecisionStatusStrip';

const DOCK_HEIGHT =
  'max-h-[max(calc(var(--chat-panel-height,100vh)*0.6),12rem)]';
const DOCK_HEIGHT_WITH_RESULTS =
  'max-h-[max(calc(var(--chat-panel-height,100vh)*0.6),min(18rem,calc(var(--chat-panel-height,100vh)-7rem)))]';

export interface ConnectedDecisionChatPromptProps {
  readonly bots: BotsClient | undefined;
  readonly chat: DecisionChat;
  readonly onOpen: (decisionId: string) => void;
  readonly focusComposer?: () => void;
  readonly makeRoom?: boolean;
}

function resultOf(
  snapshot: DecisionsSnapshot,
  decision: BotDecisionView,
): DecisionResult {
  return {
    decision,
    pending: snapshot.pending.get(decision.decisionId),
    outcome: snapshot.outcomes.get(decision.decisionId),
  };
}

function shownResults(
  snapshot: DecisionsSnapshot,
  related: readonly BotDecisionView[],
  waiting: readonly BotDecisionView[],
  currentId: string | null,
  seen: ReadonlySet<string>,
): DecisionResult[] {
  const results = related
    .filter((decision) => decision.decisionId !== currentId)
    .map((decision) => resultOf(snapshot, decision));
  const unsettled = results.filter(
    ({ pending, outcome }) => pending !== undefined || outcome !== undefined,
  );
  const latest = results
    .filter(
      ({ decision, pending, outcome }) =>
        pending === undefined &&
        outcome === undefined &&
        seen.has(decision.decisionId) &&
        !waiting.includes(decision) &&
        !waiting.some(({ decisionId }) => decisionId === decision.replacedBy),
    )
    .sort((left, right) =>
      left.decision.updatedAt.localeCompare(right.decision.updatedAt),
    )
    .slice(-1);
  return [...latest, ...unsettled];
}

function answeredRevision({
  decision,
  pending,
  outcome,
}: DecisionResult): number {
  const attempt = pending ?? outcome?.attempt;
  if (attempt !== undefined) return attempt.revision;
  const answer = latestAnswer(decision);
  return answer?.revision === decision.revision
    ? decision.revision - 1
    : decision.revision;
}

function resultPhase({ pending, outcome }: DecisionResult): string {
  return pending === undefined ? (outcome?.kind ?? 'settled') : 'pending';
}

function useDecisionAnnouncement(
  waiting: readonly BotDecisionView[],
  results: readonly DecisionResult[],
  current: DecisionResult | null,
  botName: (botId: string) => string,
): StatusAnnouncement | null {
  const [announcement, setAnnouncement] = useState<StatusAnnouncement | null>(
    null,
  );
  const announced = useRef(new Set<string>());
  const problem =
    current === null || resultProblem(current) === null ? null : current;
  const events = [
    ...waiting.map((decision) => ({
      id: `${decision.decisionId}:${String(decision.revision)}:waiting`,
      text:
        decision.decisionId === problem?.decision.decisionId
          ? null
          : DECISIONS_COPY.chat.arrived(
              botName(decision.botId),
              decision.content.title,
            ),
    })),
    ...[...results, ...(problem === null ? [] : [problem])].map((result) => {
      const problem = resultProblem(result);
      const title = resultTitle(result, botName(result.decision.botId));
      return {
        id: `${result.decision.decisionId}:${String(answeredRevision(result))}:${title}`,
        text: problem === null ? title : `${problem.title}. ${problem.body}`,
      };
    }),
  ];
  const key = events.map(({ id }) => id).join('\n');
  const latest = useRef(events);
  latest.current = events;
  useEffect(() => {
    const fresh = latest.current.filter(({ id }) => !announced.current.has(id));
    announced.current = new Set(latest.current.map(({ id }) => id));
    const texts = fresh.flatMap(({ text }) => (text === null ? [] : [text]));
    if (texts.length === 0) return;
    setAnnouncement({
      id: fresh.map(({ id }) => id).join('\n'),
      text: texts.join('. '),
    });
  }, [key]);
  return announcement;
}

function DecisionChatPrompt({
  store,
  chat,
  onOpen,
  focusComposer,
  makeRoom = false,
}: Omit<ConnectedDecisionChatPromptProps, 'bots'> & {
  readonly store: DecisionsStore;
}): JSX.Element {
  const snapshot = useDecisionsSnapshot(store);
  const drafts = useDecisionDrafts(store.drafts);
  const decisions = useMemo(() => projectDecisions(snapshot), [snapshot]);
  const now = useDecisionClock(decisions);
  const directory = useBotIdentityDirectory();
  const botName = (botId: string): string =>
    directory?.get(botId)?.name ?? DECISIONS_COPY.botUnknown;
  const related = decisions.filter((decision) =>
    decisionBelongsToChat(decision, chat),
  );
  const { waiting } = groupOpenDecisions(related, now);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const current =
    waiting.find(({ decisionId }) => decisionId === selectedId) ??
    waiting[0] ??
    null;
  const currentId = current?.decisionId ?? null;
  if (currentId !== null && currentId !== selectedId) setSelectedId(currentId);

  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  if (waiting.some(({ decisionId }) => !seen.has(decisionId)))
    setSeen(new Set([...seen, ...waiting.map(({ decisionId }) => decisionId)]));
  const results = shownResults(snapshot, related, waiting, currentId, seen);
  const currentResult = current === null ? null : resultOf(snapshot, current);
  const settling =
    currentResult?.pending !== undefined ||
    currentResult?.outcome?.kind === 'sending';
  const announcement = useDecisionAnnouncement(
    waiting,
    results,
    currentResult,
    botName,
  );

  const host = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const ownsFocus = useRef(false);
  const layout = [
    currentId ?? '',
    ...results.map(({ decision }) => decision.decisionId),
  ].join('\n');
  const phases = [...results, ...(currentResult ? [currentResult] : [])]
    .map((result) => `${result.decision.decisionId}:${resultPhase(result)}`)
    .join('\n');
  useEffect(() => {
    const root = host.current;
    if (root === null) return;
    let doc = root.ownerDocument;
    const release = (): void => {
      ownsFocus.current = false;
    };
    const listen = (): void => {
      doc = root.ownerDocument;
      doc.addEventListener('focusin', release, true);
      doc.addEventListener('pointerdown', release, true);
    };
    const stop = (): void => {
      doc.removeEventListener('focusin', release, true);
      doc.removeEventListener('pointerdown', release, true);
    };
    const adopt = (): void => {
      stop();
      listen();
    };
    const panel = root.closest(`[${PANEL_CONTENT_HOST_ATTRIBUTE}]`);
    panel?.addEventListener(PANEL_CONTENT_ADOPTED_EVENT, adopt);
    listen();
    return (): void => {
      panel?.removeEventListener(PANEL_CONTENT_ADOPTED_EVENT, adopt);
      stop();
    };
  }, []);
  const claimFocus = (): void => {
    ownsFocus.current = true;
  };
  useLayoutEffect(() => {
    const doc = host.current?.ownerDocument;
    if (!ownsFocus.current || doc === undefined) return;
    const active = doc.activeElement;
    if (active !== null && active !== doc.body) return;
    ownsFocus.current = false;
    if (card.current === null) focusComposer?.();
    else card.current.focus();
  }, [focusComposer, layout, phases]);

  const [foldedForRoom, setFoldedForRoom] = useState(makeRoom);
  useLayoutEffect(() => {
    setFoldedForRoom(makeRoom && !ownsFocus.current);
  }, [makeRoom]);

  const clickedLayout = useRef<string | null>(null);
  const guardClick = (event: MouseEvent): void => {
    if (event.detail <= 1) clickedLayout.current = layout;
    else if (clickedLayout.current !== null && clickedLayout.current !== layout)
      dropRepeatedClick(event);
  };

  const draft = current === null ? null : draftFor(drafts, current);
  const updateDraft = (
    change: (draft: DecisionDraft) => DecisionDraft,
  ): void => {
    if (currentId !== null) store.drafts.update(currentId, change);
  };
  const answer = (
    build: (
      draft: DecisionDraft,
      decision: BotDecisionView,
    ) => BotDecisionAnswer | null,
  ): void => {
    const raw = snapshot.decisions.find(
      ({ decisionId }) => decisionId === currentId,
    );
    if (raw === undefined) return;
    const built = build(draftFor(drafts, raw), raw);
    if (built !== null) store.answer(raw, built);
  };
  const dismiss = (decisionId: string): void => {
    const settled = !snapshot.outcomes.has(decisionId);
    store.clearOutcome(decisionId);
    setSeen(
      new Set(
        [...seen].filter(
          (id) =>
            id !== decisionId &&
            (!settled || snapshot.pending.has(id) || snapshot.outcomes.has(id)),
        ),
      ),
    );
  };
  const step = (by: 1 | -1): void => {
    const next =
      current === null ? undefined : waiting[waiting.indexOf(current) + by];
    if (next === undefined) return;
    clickedLayout.current = null;
    setSelectedId(next.decisionId);
  };
  const row = (result: DecisionResult): JSX.Element => {
    const { decisionId, botId } = result.decision;
    const review =
      decisionId !== currentId && waiting.includes(result.decision)
        ? { onReview: (): void => setSelectedId(decisionId) }
        : {};
    return (
      <DecisionResultRow
        key={decisionId}
        {...result}
        {...review}
        botName={botName(botId)}
        onUndo={(): void => {
          store.undo(decisionId);
          setSelectedId(decisionId);
        }}
        onSendNow={(): void => store.sendNow(decisionId)}
        onRetry={(): void => store.retry(decisionId)}
        onDismiss={(): void => dismiss(decisionId)}
      />
    );
  };

  return (
    <div
      ref={host}
      onClickCapture={guardClick}
      onFocusCapture={claimFocus}
      onPointerDownCapture={claimFocus}
    >
      <StatusAnnouncer
        announcement={announcement}
        privacy="block"
        data-testid="decision-chat-prompt-announcer"
      />
      {current === null && results.length === 0 ? null : (
        <div
          className={`flex flex-col gap-2 pb-2 ${results.length === 0 ? DOCK_HEIGHT : DOCK_HEIGHT_WITH_RESULTS}`}
          data-testid="decision-chat-dock"
        >
          {results.length === 0 ? null : (
            <OverlayScrollArea
              className="shrink-0"
              viewportClassName="max-h-[clamp(4.5rem,calc(var(--chat-panel-height,100vh)*0.2),12rem)]"
            >
              <Stack gap="inline">{results.map(row)}</Stack>
            </OverlayScrollArea>
          )}
          {current === null || draft === null ? null : (
            <DecisionPromptCard
              key={current.decisionId}
              cardRef={card}
              decision={current}
              botName={botName(current.botId)}
              now={now}
              draft={{
                ...draft,
                foldedInChat: draft.foldedInChat || foldedForRoom,
              }}
              position={{
                index: waiting.indexOf(current),
                count: waiting.length,
              }}
              settling={settling}
              status={
                currentResult !== null &&
                (settling || resultProblem(currentResult) !== null)
                  ? row(currentResult)
                  : undefined
              }
              onStep={step}
              onFoldedChange={(foldedInChat): void => {
                setFoldedForRoom(false);
                updateDraft((stored) => ({ ...stored, foldedInChat }));
              }}
              onPick={(questionId, optionId): void =>
                updateDraft((draft) => ({
                  ...draft,
                  picks: { ...draft.picks, [questionId]: optionId },
                }))
              }
              onNoteChange={(note): void =>
                updateDraft((draft) => ({ ...draft, note }))
              }
              onRemoveComment={(index): void =>
                updateDraft((draft) => ({
                  ...draft,
                  comments: draft.comments.filter(
                    (_, position) => position !== index,
                  ),
                }))
              }
              onApprove={(): void => answer(approveRecommendedAnswer)}
              onApproveChanges={(): void =>
                answer((draft, { content }) =>
                  approveChangesAnswer(content, draft.picks, draft),
                )
              }
              onHold={(): void => answer(holdAnswer)}
              onSnooze={(choice): void =>
                answer((draft) =>
                  snoozeAnswer(snoozeUntil(choice, Date.now()), draft),
                )
              }
              onOpen={(): void => onOpen(current.decisionId)}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function ConnectedDecisionChatPrompt({
  bots,
  chat,
  ...props
}: ConnectedDecisionChatPromptProps): JSX.Element | null {
  const store = decisionsStoreFor(bots);
  if (store === null) return null;
  return (
    <DecisionChatPrompt
      key={`${chat.projectId}\n${chat.worktreeId}\n${chat.chatId}`}
      store={store}
      chat={chat}
      {...props}
    />
  );
}
