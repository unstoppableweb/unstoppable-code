'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { EmptyState, ErrorState, Surface } from '@canopy/ui-shared/components';
import { useBotIdentity, useBotIdentityDirectory } from '@canopy/ui-shared';
import { RaisedHandIcon } from '@canopy/ui-shared/icons/AppIcons';
import { DECISIONS_COPY } from './decisions-copy';
import {
  answeredDecisions,
  approveChangesAnswer,
  approveRecommendedAnswer,
  changedPicks,
  decisionBotIds,
  decisionIsAnswerable,
  filterDecisionsByBot,
  groupOpenDecisions,
  holdAnswer,
  latestAnswer,
  nextDecisionId,
  snoozeAnswer,
  snoozeUntil,
  type DecisionTab,
  type SnoozeChoice,
} from './decisions-model';
import {
  draftFor,
  useDecisionDrafts,
  type DecisionDraft,
} from './decision-drafts';
import {
  decisionsStoreFor,
  projectDecisions,
  unsettledAttempt,
  useDecisionClock,
  useDecisionsSnapshot,
} from './decisions-store';
import { settleDecisionFocus, useDecisionFocusRequest } from './decision-focus';
import { DecisionList, type DecisionListSection } from './DecisionList';
import { DecisionDetail, type DecisionLinkActions } from './DecisionDetail';
import { DecisionStatusStrip, dropRepeatedClick } from './DecisionStatusStrip';
import {
  DECISION_COMMENTS_MAX,
  DecisionArtifactPreview,
} from './DecisionArtifactPreview';

interface DecisionSelection {
  readonly decisionId: string | null;
  readonly touched: boolean;
}

export interface DecisionsPageProps extends DecisionLinkActions {
  readonly bots: BotsClient | undefined;
  readonly initialDecisionId?: string | null;
}

const PASSING_KEYS: ReadonlySet<string> = new Set([
  'Alt',
  'CapsLock',
  'Escape',
  'Shift',
  'Tab',
]);

function ConnectedDetail({
  decision,
  ...props
}: Omit<Parameters<typeof DecisionDetail>[0], 'botName' | 'botGlyph'> & {
  readonly decision: BotDecisionView;
}): JSX.Element {
  const identity = useBotIdentity(decision.botId);
  return (
    <DecisionDetail
      {...props}
      decision={decision}
      botName={identity?.name ?? DECISIONS_COPY.botUnknown}
      botGlyph={identity?.glyph ?? null}
    />
  );
}

export function DecisionsPage({
  bots,
  initialDecisionId = null,
  onOpenChat,
  onOpenWorktree,
  onOpenUrl,
  onOpenWork,
}: DecisionsPageProps): JSX.Element {
  const store = decisionsStoreFor(bots);
  const snapshot = useDecisionsSnapshot(store);
  const decisions = useMemo(() => projectDecisions(snapshot), [snapshot]);
  const now = useDecisionClock(decisions);
  const directory = useBotIdentityDirectory();
  const [tab, setTab] = useState<DecisionTab>('open');
  const [botFilter, setBotFilter] = useState<string | null>(null);
  const [selection, setSelection] = useState<DecisionSelection>({
    decisionId: initialDecisionId,
    touched: false,
  });
  const selectedId = selection.decisionId;
  const detailPane = useRef<HTMLDivElement>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const drafts = useDecisionDrafts(store?.drafts);

  const filtered = filterDecisionsByBot(decisions, botFilter);
  const groups = groupOpenDecisions(filtered, now);
  const allGroups = groupOpenDecisions(decisions, now);
  const answered = answeredDecisions(filtered);
  const sections: DecisionListSection[] =
    tab === 'open'
      ? [
          {
            key: 'waiting',
            label: DECISIONS_COPY.groups.waiting,
            decisions: groups.waiting,
          },
          {
            key: 'held',
            label: DECISIONS_COPY.groups.held,
            decisions: groups.held,
          },
          {
            key: 'snoozed',
            label: DECISIONS_COPY.groups.snoozed,
            decisions: groups.snoozed,
          },
        ]
      : [{ key: 'answered', label: null, decisions: answered }];
  const selected =
    decisions.find((decision) => decision.decisionId === selectedId) ?? null;
  const rawSelected =
    snapshot.decisions.find((decision) => decision.decisionId === selectedId) ??
    null;
  const botIds = decisionBotIds(decisions);
  const botName = useCallback(
    (botId: string): string =>
      directory?.get(botId)?.name ?? DECISIONS_COPY.botUnknown,
    [directory],
  );

  const updateDraft = (
    decision: BotDecisionView,
    change: (draft: DecisionDraft) => DecisionDraft,
  ): void => store?.drafts.update(decision.decisionId, change);

  const show = useCallback((next: DecisionSelection): void => {
    setSelection(next);
    setPreviewPath(null);
  }, []);
  const select = useCallback(
    (decisionId: string | null): void => show({ decisionId, touched: true }),
    [show],
  );
  const openDecision = useCallback(
    (decision: BotDecisionView, touched: boolean): void => {
      setBotFilter((filter) =>
        filter === null || filter === decision.botId ? filter : null,
      );
      setTab(decisionIsAnswerable(decision) ? 'open' : 'answered');
      show({ decisionId: decision.decisionId, touched });
    },
    [show],
  );
  const openById = (decisionId: string, touched: boolean): void => {
    const decision = decisions.find(
      (candidate) => candidate.decisionId === decisionId,
    );
    if (decision === undefined) show({ decisionId, touched });
    else openDecision(decision, touched);
  };
  const touch = (): void =>
    setSelection((current) =>
      current.touched ? current : { ...current, touched: true },
    );

  const focus = useDecisionFocusRequest();
  const focusedDecision =
    focus?.decisionId === null || focus?.decisionId === undefined
      ? null
      : (decisions.find(
          (decision) => decision.decisionId === focus.decisionId,
        ) ?? null);
  useEffect(() => {
    if (focus === null) return;
    if (
      focus.decisionId !== null &&
      (snapshot.status !== 'ready' || focusedDecision === null)
    )
      return;
    settleDecisionFocus(focus);
    if (focus.botId !== null) setBotFilter(focus.botId);
    if (focusedDecision === null) {
      setTab('open');
      select(null);
      return;
    }
    openDecision(focusedDecision, false);
  }, [focus, focusedDecision, openDecision, select, snapshot.status]);

  const firstWaitingId = groups.waiting[0]?.decisionId ?? null;
  const picksFirst =
    snapshot.status === 'ready' &&
    focus === null &&
    tab === 'open' &&
    selectedId === null;
  useLayoutEffect(() => {
    if (!picksFirst || firstWaitingId === null) return;
    const pane = detailPane.current;
    if (pane === null || getComputedStyle(pane).display === 'none') return;
    show({ decisionId: firstWaitingId, touched: false });
  }, [firstWaitingId, picksFirst, show]);

  if (snapshot.status === 'loading')
    return (
      <div
        className="flex h-full items-center justify-center text-s fg-tertiary"
        role="status"
        data-testid="decisions-loading"
      >
        {DECISIONS_COPY.loading}
      </div>
    );
  if (snapshot.status === 'unsupported')
    return (
      <div className="flex h-full items-center justify-center">
        <EmptyState
          art={RaisedHandIcon}
          title={DECISIONS_COPY.unavailable}
          testId="decisions-unavailable"
        />
      </div>
    );
  if (snapshot.status === 'failed')
    return (
      <ErrorState
        message={DECISIONS_COPY.loadFailed}
        onRetry={(): void => store?.refresh()}
        retryLabel={DECISIONS_COPY.retry}
        testId="decisions-load-failed"
      />
    );

  const draft = selected === null ? null : draftFor(drafts, selected);
  const moveOnFrom = (decisionId: string): void => {
    const next =
      nextDecisionId(groups.waiting, decisionId) ??
      nextDecisionId(allGroups.waiting, decisionId);
    if (next !== null) {
      openById(next, false);
      return;
    }
    setBotFilter(null);
    select(null);
  };
  const answer = (
    build: (input: DecisionDraft) => ReturnType<typeof holdAnswer> | null,
  ): void => {
    if (
      selected === null ||
      rawSelected === null ||
      draft === null ||
      store === null
    )
      return;
    const built = build(draft);
    if (built === null) return;
    store.answer(rawSelected, built);
    moveOnFrom(selected.decisionId);
  };
  const previewArtifact =
    selected === null || previewPath === null
      ? null
      : (selected.content.artifacts.find(
          (artifact) =>
            artifact.kind === 'file' && artifact.path === previewPath,
        ) ?? null);
  const previewing =
    previewArtifact !== null && previewArtifact.kind === 'file';
  const emptyTitle =
    botFilter !== null
      ? DECISIONS_COPY.emptyFiltered
      : tab === 'open'
        ? DECISIONS_COPY.emptyOpenTitle
        : DECISIONS_COPY.emptyAnsweredTitle;
  const emptyBody =
    botFilter !== null
      ? null
      : tab === 'open'
        ? DECISIONS_COPY.emptyOpenBody
        : DECISIONS_COPY.emptyAnsweredBody;
  const listEmpty = sections.every((section) => section.decisions.length === 0);
  const fillsPage = listEmpty && selectedId === null;
  const caughtUp = tab === 'open' && allGroups.waiting.length === 0;
  const nextId =
    selected === null
      ? null
      : nextDecisionId(allGroups.waiting, selected.decisionId);

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-testid="decisions-page"
    >
      <div className="@container flex min-h-0 w-full flex-1">
        <Surface
          variant="pane"
          boundary={fillsPage ? 'none' : 'right'}
          className={`${
            selected === null ? 'flex' : 'hidden'
          } ${previewing ? '' : '@3xl:flex'} min-h-0 w-full flex-col ${
            fillsPage ? '' : '@3xl:w-80 @3xl:shrink-0 @5xl:w-96'
          }`}
        >
          <DecisionList
            tab={tab}
            onTabChange={(next): void => {
              setTab(next);
              select(null);
            }}
            openCount={allGroups.waiting.length}
            sections={sections}
            selectedId={selectedId}
            onSelect={select}
            botIds={botIds}
            botFilter={botFilter}
            onBotFilterChange={(botId): void => {
              setBotFilter(botId);
              if (botId !== null && selected?.botId !== botId) select(null);
            }}
            botName={botName}
            answerKind={(decision) =>
              (unsettledAttempt(snapshot, decision) ?? latestAnswer(decision))
                ?.answer.kind ?? null
            }
            now={now}
            emptyTitle={emptyTitle}
            emptyBody={emptyBody}
            fillsPage={fillsPage}
          />
        </Surface>
        {fillsPage ? null : (
          <div
            ref={detailPane}
            onClickCapture={(event: MouseEvent): void => {
              if (event.detail <= 1) touch();
              else if (!selection.touched) dropRepeatedClick(event);
            }}
            onKeyDownCapture={(event: KeyboardEvent): void => {
              if (
                !event.metaKey &&
                !event.ctrlKey &&
                !PASSING_KEYS.has(event.key)
              )
                touch();
            }}
            className={`${
              selected === null ? 'hidden @3xl:flex' : 'flex'
            } min-h-0 min-w-0 flex-1`}
          >
            {selected === null || draft === null ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState
                  title={
                    selectedId !== null
                      ? DECISIONS_COPY.gone
                      : caughtUp
                        ? DECISIONS_COPY.emptyOpenTitle
                        : DECISIONS_COPY.selectTitle
                  }
                  subtitle={
                    selectedId !== null
                      ? undefined
                      : caughtUp
                        ? DECISIONS_COPY.restInList
                        : DECISIONS_COPY.selectBody
                  }
                  testId="decisions-select"
                />
              </div>
            ) : (
              <>
                <div
                  className={`${
                    previewing
                      ? 'hidden @5xl:flex @5xl:w-96 @5xl:shrink-0'
                      : 'flex flex-1'
                  } min-h-0 min-w-0 flex-col`}
                >
                  <ConnectedDetail
                    key={selected.decisionId}
                    decision={selected}
                    now={now}
                    pending={snapshot.pending.get(selected.decisionId)}
                    outcome={snapshot.outcomes.get(selected.decisionId)}
                    picks={draft.picks}
                    onPick={(questionId, optionId): void =>
                      updateDraft(selected, (current) => ({
                        ...current,
                        picks: { ...current.picks, [questionId]: optionId },
                      }))
                    }
                    changed={
                      changedPicks(selected.content, draft.picks).length > 0
                    }
                    note={draft.note}
                    onNoteChange={(note): void =>
                      updateDraft(selected, (current) => ({ ...current, note }))
                    }
                    comments={draft.comments}
                    onRemoveComment={(index): void =>
                      updateDraft(selected, (current) => ({
                        ...current,
                        comments: current.comments.filter(
                          (_, position) => position !== index,
                        ),
                      }))
                    }
                    onApprove={(): void =>
                      answer((input) => approveRecommendedAnswer(input))
                    }
                    onApproveChanges={(): void =>
                      answer((input) =>
                        approveChangesAnswer(
                          selected.content,
                          input.picks,
                          input,
                        ),
                      )
                    }
                    shortcutReady={selection.touched}
                    onHold={(): void => answer((input) => holdAnswer(input))}
                    onSnooze={(choice: SnoozeChoice): void =>
                      answer((input) =>
                        snoozeAnswer(snoozeUntil(choice, Date.now()), input),
                      )
                    }
                    onUndo={(): void => store?.undo(selected.decisionId)}
                    onSendNow={(): void => store?.sendNow(selected.decisionId)}
                    previewPath={previewPath}
                    onPreview={(artifact): void =>
                      setPreviewPath(artifact.path)
                    }
                    onBack={(): void => select(null)}
                    inList={sections.some((section) =>
                      section.decisions.includes(selected),
                    )}
                    onNext={
                      nextId === null
                        ? null
                        : (): void => openById(nextId, true)
                    }
                    onOpenReplacement={(decisionId): void =>
                      openById(decisionId, true)
                    }
                    {...(onOpenChat === undefined ? {} : { onOpenChat })}
                    {...(onOpenWorktree === undefined
                      ? {}
                      : { onOpenWorktree })}
                    {...(onOpenUrl === undefined ? {} : { onOpenUrl })}
                    {...(onOpenWork === undefined ? {} : { onOpenWork })}
                  />
                </div>
                {previewArtifact !== null && previewArtifact.kind === 'file' ? (
                  <Surface
                    variant="pane"
                    boundary="left"
                    className="flex min-h-0 min-w-0 flex-1 flex-col"
                  >
                    <DecisionArtifactPreview
                      key={previewArtifact.path}
                      bots={bots}
                      decision={selected}
                      path={previewArtifact.path}
                      label={previewArtifact.label}
                      commentsFull={
                        draft.comments.length >= DECISION_COMMENTS_MAX
                      }
                      onComment={(comment): void =>
                        updateDraft(selected, (current) => ({
                          ...current,
                          comments: [...current.comments, comment].slice(
                            0,
                            DECISION_COMMENTS_MAX,
                          ),
                        }))
                      }
                      onClose={(): void => setPreviewPath(null)}
                    />
                  </Surface>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
      {store === null ? null : (
        <DecisionStatusStrip
          snapshot={snapshot}
          store={store}
          selectedId={selectedId}
          onOpen={(decision, attempt): void =>
            openDecision(
              decision,
              attempt.revision === decision.revision &&
                snapshot.outcomes.get(decision.decisionId)?.kind !== 'changed',
            )
          }
          onRetry={(decisionId): void => {
            store.retry(decisionId);
            if (decisionId === selectedId) moveOnFrom(decisionId);
          }}
        />
      )}
    </div>
  );
}
