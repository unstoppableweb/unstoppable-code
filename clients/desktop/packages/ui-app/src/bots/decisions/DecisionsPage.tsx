'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { BotsClient } from '@canopy/app-core';
import type {
  BotDecisionComment,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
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
  nextDecisionId,
  recommendedPicks,
  snoozeAnswer,
  snoozeUntil,
  type DecisionPicks,
  type DecisionTab,
  type SnoozeChoice,
} from './decisions-model';
import {
  decisionsStoreFor,
  projectDecisions,
  useDecisionClock,
  useDecisionsSnapshot,
} from './decisions-store';
import { settleDecisionFocus, useDecisionFocusRequest } from './decision-focus';
import { DecisionList, type DecisionListSection } from './DecisionList';
import { DecisionDetail, type DecisionLinkActions } from './DecisionDetail';
import {
  DECISION_COMMENTS_MAX,
  DecisionArtifactPreview,
} from './DecisionArtifactPreview';

interface DecisionDraft {
  readonly picks: DecisionPicks;
  readonly note: string;
  readonly comments: readonly BotDecisionComment[];
}

export interface DecisionsPageProps extends DecisionLinkActions {
  readonly bots: BotsClient | undefined;
  readonly initialDecisionId?: string | null;
}

const EMPTY_DRAFT: DecisionDraft = { picks: {}, note: '', comments: [] };

function touchedPicks(
  decision: BotDecisionView,
  touched: DecisionPicks,
): DecisionPicks {
  const picks: Record<string, string> = {};
  for (const question of decision.content.questions) {
    const optionId = touched[question.id];
    if (
      optionId !== undefined &&
      question.options.some((option) => option.id === optionId)
    )
      picks[question.id] = optionId;
  }
  return picks;
}

function draftFor(
  drafts: ReadonlyMap<string, DecisionDraft>,
  decision: BotDecisionView,
): DecisionDraft {
  const stored = drafts.get(decision.decisionId) ?? EMPTY_DRAFT;
  return {
    ...stored,
    picks: {
      ...recommendedPicks(decision.content),
      ...touchedPicks(decision, stored.picks),
    },
  };
}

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
}: DecisionsPageProps): JSX.Element {
  const store = decisionsStoreFor(bots);
  const snapshot = useDecisionsSnapshot(store);
  const decisions = useMemo(() => projectDecisions(snapshot), [snapshot]);
  const now = useDecisionClock(decisions);
  const directory = useBotIdentityDirectory();
  const [tab, setTab] = useState<DecisionTab>('open');
  const [botFilter, setBotFilter] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialDecisionId,
  );
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, DecisionDraft>>(
    () => new Map(),
  );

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

  const updateDraft = useCallback(
    (
      decision: BotDecisionView,
      change: (draft: DecisionDraft) => DecisionDraft,
    ): void => {
      setDrafts((current) => {
        const next = new Map(current);
        next.set(
          decision.decisionId,
          change(current.get(decision.decisionId) ?? EMPTY_DRAFT),
        );
        return next;
      });
    },
    [],
  );
  const clearDraft = useCallback((decisionId: string): void => {
    setDrafts((current) => {
      if (!current.has(decisionId)) return current;
      const next = new Map(current);
      next.delete(decisionId);
      return next;
    });
  }, []);

  const select = useCallback((decisionId: string | null): void => {
    setSelectedId(decisionId);
    setPreviewPath(null);
  }, []);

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
    setBotFilter((filter) =>
      filter === null || filter === focusedDecision.botId ? filter : null,
    );
    setTab(decisionIsAnswerable(focusedDecision) ? 'open' : 'answered');
    select(focusedDecision.decisionId);
  }, [focus, focusedDecision, select, snapshot.status]);

  const seenOutcomes = useRef(snapshot.outcomes);
  useEffect(() => {
    const previous = seenOutcomes.current;
    seenOutcomes.current = snapshot.outcomes;
    for (const [decisionId, outcome] of snapshot.outcomes)
      if (outcome.kind === 'sent' && previous.get(decisionId) !== outcome)
        clearDraft(decisionId);
  }, [snapshot.outcomes, clearDraft]);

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
    setPreviewPath(null);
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
  const nextId =
    selected === null
      ? null
      : nextDecisionId(allGroups.waiting, selected.decisionId);

  return (
    <div
      className="@container flex h-full min-h-0 w-full"
      data-testid="decisions-page"
    >
      <Surface
        variant="pane"
        boundary="right"
        className={`${
          selected === null ? 'flex' : 'hidden'
        } ${previewing ? '' : '@3xl:flex'} min-h-0 w-full flex-col @3xl:w-80 @3xl:shrink-0 @5xl:w-96`}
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
          onBotFilterChange={setBotFilter}
          botName={botName}
          now={now}
          emptyTitle={emptyTitle}
          emptyBody={emptyBody}
        />
      </Surface>
      <div
        className={`${
          selected === null ? 'hidden @3xl:flex' : 'flex'
        } min-h-0 min-w-0 flex-1`}
      >
        {selected === null || draft === null ? (
          <div className="flex flex-1 items-center justify-center">
            <EmptyState
              title={
                selectedId === null
                  ? DECISIONS_COPY.selectTitle
                  : DECISIONS_COPY.gone
              }
              subtitle={
                selectedId === null ? DECISIONS_COPY.selectBody : undefined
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
                changed={changedPicks(selected.content, draft.picks).length > 0}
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
                    approveChangesAnswer(selected.content, input.picks, input),
                  )
                }
                onHold={(): void => answer((input) => holdAnswer(input))}
                onSnooze={(choice: SnoozeChoice): void =>
                  answer((input) =>
                    snoozeAnswer(snoozeUntil(choice, Date.now()), input),
                  )
                }
                onUndo={(): void => store?.undo(selected.decisionId)}
                onSendNow={(): void => store?.sendNow(selected.decisionId)}
                onRetry={(): void => store?.retry(selected.decisionId)}
                onDismissOutcome={(): void =>
                  store?.clearOutcome(selected.decisionId)
                }
                previewPath={previewPath}
                onPreview={(artifact): void => setPreviewPath(artifact.path)}
                onBack={(): void => select(null)}
                onNext={nextId === null ? null : (): void => select(nextId)}
                onOpenReplacement={(decisionId): void => select(decisionId)}
                {...(onOpenChat === undefined ? {} : { onOpenChat })}
                {...(onOpenWorktree === undefined ? {} : { onOpenWorktree })}
                {...(onOpenUrl === undefined ? {} : { onOpenUrl })}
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
                  commentsFull={draft.comments.length >= DECISION_COMMENTS_MAX}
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
    </div>
  );
}
