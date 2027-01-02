import { randomUUID } from 'node:crypto';
import {
  BOT_DECISION_ANSWERABLE_STATES,
  BOT_DECISION_LIMITS,
  BOT_DECISION_WATCHER_KIND,
  BOT_DECISIONS_VERSION,
  type BotDecisionAnswer,
  type BotDecisionAnswerOrigin,
  type BotDecisionAnswerEntry,
  type BotDecisionChange,
  type BotDecisionComment,
  type BotDecisionId,
  type BotDecisionPick,
  type BotDecisionRecord,
  type BotDecisionRefusal,
  type BotDecisionReceipt,
  type BotDecisionState,
  type BotDecisionsFile,
  type BotDecisionView,
  type BotWorkItem,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { stringifyBotWatcherPayload } from './monitors';

export interface BotDecisionRefused {
  readonly ok: false;
  readonly reason: BotDecisionRefusal;
  readonly message: string;
  readonly currentRevision?: number;
}

export type BotDecisionApplied =
  | {
      readonly ok: true;
      readonly file: BotDecisionsFile;
      readonly decision: BotDecisionRecord;
      readonly replaced: BotDecisionRecord | null;
    }
  | BotDecisionRefused;

export type BotDecisionAnswered =
  | {
      readonly ok: true;
      readonly file: BotDecisionsFile;
      readonly decision: BotDecisionRecord;
      readonly entry: BotDecisionAnswerEntry;
    }
  | BotDecisionRefused;

export function emptyBotDecisionsFile(): BotDecisionsFile {
  return { version: BOT_DECISIONS_VERSION, decisions: [], receipts: [] };
}

export function newBotDecisionId(): BotDecisionId {
  return `bot_decision_${randomUUID()}`;
}

export function isBotDecisionOpen(record: BotDecisionRecord): boolean {
  return BOT_DECISION_ANSWERABLE_STATES.includes(record.state);
}

export function botDecisionView(
  record: BotDecisionRecord,
  now: Date,
): BotDecisionView {
  const end =
    record.closedAt === null ? now.getTime() : Date.parse(record.closedAt);
  return {
    ...record,
    waitedMs: Math.max(0, end - Date.parse(record.openedAt)),
  };
}

function refused(
  reason: BotDecisionRefusal,
  message: string,
  currentRevision?: number,
): BotDecisionRefused {
  return {
    ok: false,
    reason,
    message,
    ...(currentRevision !== undefined && { currentRevision }),
  };
}

function refusedWorkLink(
  file: BotDecisionsFile,
  sent: readonly string[] | undefined,
  linked: readonly string[] | undefined,
  known: ReadonlySet<string>,
  own: BotDecisionId | undefined,
): BotDecisionRefused | null {
  const missing = sent?.find((itemId) => !known.has(itemId));
  if (missing !== undefined)
    return refused(
      'invalid_change',
      `This Bot has no work item ${missing}. Use an itemId that TrackWork or ListWork returned.`,
    );
  for (const itemId of linked ?? []) {
    const other = file.decisions.find(
      (record) =>
        record.decisionId !== own &&
        isBotDecisionOpen(record) &&
        record.content.links.workItemIds?.includes(itemId) === true,
    );
    if (other !== undefined)
      return refused(
        'invalid_change',
        `Work item ${itemId} already waits for decision ${other.decisionId}. Update or replace that decision instead of opening another.`,
      );
  }
  return null;
}

export function linkBotDecisionsToWork(
  file: BotDecisionsFile,
  items: readonly BotWorkItem[],
): BotDecisionsFile | null {
  const blocked = items.filter((item) => item.status === 'needs_you');
  const open = file.decisions.filter(isBotDecisionOpen);
  const owners = new Map<string, BotDecisionId[]>();
  for (const item of blocked) {
    const latest = item.updates[item.updates.length - 1];
    const itemText = [
      item.title,
      item.summary,
      item.nextStep,
      latest?.title,
      latest?.detail,
    ].join('\n');
    owners.set(
      item.itemId,
      open
        .filter(
          (record) =>
            record.content.links.workItemIds?.includes(item.itemId) === true ||
            record.content.blocks.includes(item.itemId) ||
            itemText.includes(record.decisionId),
        )
        .map((record) => record.decisionId),
    );
  }
  let changed = false;
  const decisions = file.decisions.map((record) => {
    if (
      !isBotDecisionOpen(record) ||
      record.content.links.workItemIds !== undefined
    )
      return record;
    const workItemIds = blocked
      .map((item) => item.itemId)
      .filter((itemId) => {
        const candidates = owners.get(itemId) ?? [];
        return candidates.length === 1 && candidates[0] === record.decisionId;
      })
      .slice(0, BOT_DECISION_LIMITS.workItems);
    if (workItemIds.length === 0) return record;
    changed = true;
    return {
      ...record,
      content: {
        ...record.content,
        links: { ...record.content.links, workItemIds },
      },
    };
  });
  return changed ? { ...file, decisions } : null;
}

function prune(decisions: BotDecisionRecord[]): BotDecisionRecord[] {
  const keep = (record: BotDecisionRecord): boolean =>
    isBotDecisionOpen(record) ||
    record.answers.some((entry) => entry.delivery.state === 'pending');
  const removable = decisions
    .filter((record) => !keep(record))
    .sort((left, right) =>
      (left.closedAt ?? left.updatedAt).localeCompare(
        right.closedAt ?? right.updatedAt,
      ),
    );
  let excess = decisions.length - BOT_DECISION_LIMITS.retainedPerBot;
  const dropped = new Set<string>();
  for (const record of removable) {
    if (excess <= 0) break;
    dropped.add(record.decisionId);
    excess -= 1;
  }
  return decisions.filter((record) => !dropped.has(record.decisionId));
}

function withReceipt(
  receipts: readonly BotDecisionReceipt[],
  receipt: BotDecisionReceipt,
): BotDecisionReceipt[] {
  const next = [
    ...receipts.filter((existing) => existing.key !== receipt.key),
    receipt,
  ];
  return next.slice(-BOT_DECISION_LIMITS.receipts);
}

function replaceRecord(
  decisions: readonly BotDecisionRecord[],
  record: BotDecisionRecord,
): BotDecisionRecord[] {
  return decisions.map((existing) =>
    existing.decisionId === record.decisionId ? record : existing,
  );
}

export function applyBotDecisionChange(
  file: BotDecisionsFile,
  input: {
    readonly botId: BotId;
    readonly change: BotDecisionChange;
    readonly receipt: Omit<BotDecisionReceipt, 'decisionId'>;
    readonly knownWorkItemIds: ReadonlySet<string>;
  },
  now: Date,
  newId: () => BotDecisionId,
): BotDecisionApplied {
  const at = now.toISOString();
  const { change } = input;
  const find = (decisionId: string): BotDecisionRecord | undefined =>
    file.decisions.find((record) => record.decisionId === decisionId);

  if (change.kind === 'open') {
    let replaced: BotDecisionRecord | null = null;
    if (change.replaces !== undefined) {
      const target = find(change.replaces);
      if (target === undefined)
        return refused(
          'decision_not_found',
          'There is no decision with that ID for this Bot.',
        );
      if (!isBotDecisionOpen(target))
        return refused(
          'not_open',
          `That decision is ${target.state}, so it can't be replaced.`,
        );
      replaced = target;
    }
    const workItemIds =
      change.content.links.workItemIds ?? replaced?.content.links.workItemIds;
    const refusedLink = refusedWorkLink(
      file,
      change.content.links.workItemIds,
      workItemIds,
      input.knownWorkItemIds,
      replaced?.decisionId,
    );
    if (refusedLink !== null) return refusedLink;
    const openCount = file.decisions.filter(isBotDecisionOpen).length;
    if (openCount - (replaced ? 1 : 0) >= BOT_DECISION_LIMITS.openPerBot)
      return refused(
        'open_limit',
        `This Bot already has ${String(BOT_DECISION_LIMITS.openPerBot)} open decisions. Withdraw or replace one first.`,
      );
    const decisionId = newId();
    const record: BotDecisionRecord = {
      decisionId,
      botId: input.botId,
      state: 'open',
      revision: 1,
      content: {
        ...change.content,
        links: {
          ...change.content.links,
          ...(workItemIds !== undefined && { workItemIds }),
        },
      },
      openedBy: 'bot',
      openedIn: change.openedIn,
      openedAt: at,
      updatedAt: at,
      closedAt: null,
      snoozedUntil: null,
      replaces: replaced?.decisionId ?? null,
      replacedBy: null,
      withdrawReason: null,
      answers: [],
    };
    const closedReplacement: BotDecisionRecord | null = replaced
      ? {
          ...replaced,
          state: 'replaced',
          revision: replaced.revision + 1,
          updatedAt: at,
          closedAt: at,
          replacedBy: decisionId,
        }
      : null;
    const decisions = closedReplacement
      ? replaceRecord(file.decisions, closedReplacement)
      : [...file.decisions];
    decisions.push(record);
    return {
      ok: true,
      decision: record,
      replaced: closedReplacement,
      file: {
        ...file,
        decisions: prune(decisions),
        receipts: withReceipt(file.receipts, { ...input.receipt, decisionId }),
      },
    };
  }

  const target = find(change.decisionId);
  if (target === undefined)
    return refused(
      'decision_not_found',
      'There is no decision with that ID for this Bot.',
    );
  if (!isBotDecisionOpen(target))
    return refused(
      'not_open',
      `That decision is ${target.state}, so it can't be changed.`,
    );

  if (change.kind === 'update') {
    if (
      change.expectedRevision !== undefined &&
      change.expectedRevision !== target.revision
    )
      return refused(
        'revision_conflict',
        `The decision changed since you read it; its revision is now ${String(target.revision)}.`,
        target.revision,
      );
    const { patch } = change;
    const workItemIds =
      patch.links?.workItemIds ?? target.content.links.workItemIds;
    if (patch.links?.workItemIds !== undefined) {
      const refusedLink = refusedWorkLink(
        file,
        patch.links.workItemIds,
        patch.links.workItemIds,
        input.knownWorkItemIds,
        target.decisionId,
      );
      if (refusedLink !== null) return refusedLink;
    }
    const content = {
      ...target.content,
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.summary !== undefined && { summary: patch.summary }),
      ...(patch.blocks !== undefined && { blocks: patch.blocks }),
      ...(patch.context !== undefined && { context: patch.context }),
      ...(patch.recommendation !== undefined && {
        recommendation: patch.recommendation,
      }),
      ...(patch.questions !== undefined && { questions: patch.questions }),
      ...(patch.artifacts !== undefined && { artifacts: patch.artifacts }),
      ...(patch.links !== undefined && {
        links: {
          ...patch.links,
          ...(workItemIds !== undefined && { workItemIds }),
        },
      }),
    };
    const record: BotDecisionRecord = {
      ...target,
      content,
      revision: target.revision + 1,
      updatedAt: at,
    };
    return {
      ok: true,
      decision: record,
      replaced: null,
      file: {
        ...file,
        decisions: replaceRecord(file.decisions, record),
        receipts: withReceipt(file.receipts, {
          ...input.receipt,
          decisionId: record.decisionId,
        }),
      },
    };
  }

  const record: BotDecisionRecord = {
    ...target,
    state: 'withdrawn',
    revision: target.revision + 1,
    updatedAt: at,
    closedAt: at,
    snoozedUntil: null,
    withdrawReason: change.reason ?? null,
  };
  return {
    ok: true,
    decision: record,
    replaced: null,
    file: {
      ...file,
      decisions: prune(replaceRecord(file.decisions, record)),
      receipts: withReceipt(file.receipts, {
        ...input.receipt,
        decisionId: record.decisionId,
      }),
    },
  };
}

export function botDecisionAnswerMessageId(
  decisionId: BotDecisionId,
  index: number,
): string {
  return `bot-decision-${decisionId.slice('bot_decision_'.length)}-${String(index + 1)}`;
}

export function botDecisionStateAfterAnswer(
  kind: BotDecisionAnswer['kind'],
): BotDecisionState {
  if (kind === 'hold') return 'held';
  if (kind === 'snooze') return 'open';
  return 'answered';
}

export function isRemoteBotDecisionAnswer(
  entry: Pick<BotDecisionAnswerEntry, 'answeredFrom'>,
): boolean {
  return entry.answeredFrom !== 'this_computer';
}

export function answerBotDecision(
  file: BotDecisionsFile,
  input: {
    readonly decisionId: BotDecisionId;
    readonly expectedRevision: number;
    readonly answer: BotDecisionAnswer;
    readonly answeredFrom?: BotDecisionAnswerOrigin;
    readonly receipt: Omit<BotDecisionReceipt, 'decisionId' | 'userMessageId'>;
  },
  now: Date,
): BotDecisionAnswered {
  const target = file.decisions.find(
    (record) => record.decisionId === input.decisionId,
  );
  if (target === undefined)
    return refused(
      'decision_not_found',
      'There is no decision with that ID for this Bot.',
    );
  if (!isBotDecisionOpen(target))
    return refused(
      'not_open',
      `That decision is ${target.state}, so it can't be answered.`,
    );
  if (input.expectedRevision !== target.revision)
    return refused(
      'revision_conflict',
      `The decision changed since it was shown; its revision is now ${String(target.revision)}.`,
      target.revision,
    );
  const { answer } = input;
  if (answer.kind === 'approve_with_changes') {
    for (const pick of answer.picks) {
      const question = target.content.questions.find(
        (candidate) => candidate.id === pick.questionId,
      );
      if (
        question === undefined ||
        !question.options.some((option) => option.id === pick.optionId)
      )
        return refused(
          'invalid_answer',
          'Each pick must name a question and one of its options.',
        );
    }
  }
  if (answer.comments !== undefined) {
    const files = new Set(
      target.content.artifacts.flatMap((artifact) =>
        artifact.kind === 'file' ? [artifact.path] : [],
      ),
    );
    if (answer.comments.some((comment) => !files.has(comment.artifactPath)))
      return refused(
        'invalid_answer',
        'Each comment must be on one of the decision’s file artifacts.',
      );
  }
  if (answer.kind === 'snooze') {
    const until = Date.parse(answer.until);
    if (!Number.isFinite(until) || until <= now.getTime())
      return refused('invalid_answer', 'Snooze until a time in the future.');
  }
  const state = botDecisionStateAfterAnswer(answer.kind);
  const final = state === 'answered';
  if (target.answers.length >= BOT_DECISION_LIMITS.answers - (final ? 0 : 1))
    return refused(
      'invalid_answer',
      'This decision has been held or snoozed too many times. Approve it, or ask the Bot to replace it.',
    );
  const at = now.toISOString();
  const revision = target.revision + 1;
  const userMessageId = botDecisionAnswerMessageId(
    target.decisionId,
    target.answers.length,
  );
  const entry: BotDecisionAnswerEntry = {
    answer,
    answeredBy: 'person',
    ...(input.answeredFrom && { answeredFrom: input.answeredFrom }),
    answeredAt: at,
    revision,
    delivery: {
      userMessageId,
      state: 'pending',
      attempts: 0,
      deliveredAt: null,
    },
  };
  const record: BotDecisionRecord = {
    ...target,
    state,
    revision,
    updatedAt: at,
    closedAt: final ? at : null,
    snoozedUntil: answer.kind === 'snooze' ? answer.until : null,
    answers: [...target.answers, entry],
  };
  return {
    ok: true,
    decision: record,
    entry,
    file: {
      ...file,
      decisions: replaceRecord(file.decisions, record),
      receipts: withReceipt(file.receipts, {
        ...input.receipt,
        decisionId: record.decisionId,
        userMessageId,
      }),
    },
  };
}

export function effectiveBotDecisionPicks(
  record: BotDecisionRecord,
  answer: BotDecisionAnswer,
): BotDecisionPick[] {
  const changed = answer.kind === 'approve_with_changes' ? answer.picks : [];
  return record.content.questions.map((question) => {
    const pick = changed.find(
      (candidate) => candidate.questionId === question.id,
    );
    const recommended = question.options.find(
      (option) => option.recommended === true,
    );
    return {
      questionId: question.id,
      optionId: pick?.optionId ?? recommended?.id ?? question.options[0].id,
    };
  });
}

export function botDecisionShortId(decisionId: BotDecisionId): string {
  return decisionId.slice('bot_decision_'.length, 'bot_decision_'.length + 8);
}

function commentLine(comment: BotDecisionComment): string {
  const where =
    comment.screenIndex === undefined
      ? 'Comment'
      : `Comment on screen ${String(comment.screenIndex)}`;
  return `${where}: ${comment.text}`;
}

export interface BotDecisionAnswerMessage {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  text: string;
  hiddenContextText: string;
  watcherFired: { kind: string };
  remoteInput: boolean;
}

const ANSWER_HEADLINES: Readonly<Record<BotDecisionAnswer['kind'], string>> = {
  approve_recommended: 'Approved as recommended',
  approve_with_changes: 'Approved with changes',
  hold: 'On hold',
  snooze: 'Snoozed',
};

const ANSWER_GUIDANCE: Readonly<Record<BotDecisionAnswer['kind'], string>> = {
  approve_recommended:
    'The person approved the recommended option for every question. Carry on with the work this decision blocked.',
  approve_with_changes:
    'The person approved with the picks below, which replace your recommendation where they differ, and may have added a note. Carry on with the work this decision blocked, following their picks and note.',
  hold: "The person put this decision on hold. Keep the work it blocks waiting and don't act on it until they answer again. You may update or withdraw the decision.",
  snooze:
    'The person snoozed this decision until snoozedUntil and will come back to it then. Keep the work it blocks waiting.',
};

const CLOSED_GUIDANCE =
  'You withdrew or replaced this decision before this answer reached you, so it needs no action. Open a new decision if you still need the person to choose.';

const WORK_ANSWERED_GUIDANCE =
  "This answer didn't change the work items in workItemIds. When you resume one, update it with TrackWork; set it done only when its work is finished.";

const WORK_WAITING_GUIDANCE =
  'The work items in workItemIds still wait for this decision. Leave their status as it is.';

export function botDecisionAnswerMessage(
  record: BotDecisionRecord,
  entry: BotDecisionAnswerEntry,
  brand: { readonly displayName: string; readonly toolNamespace: string },
): BotDecisionAnswerMessage {
  const { answer } = entry;
  const state = botDecisionStateAfterAnswer(answer.kind);
  const closed =
    state !== 'answered' &&
    (record.state === 'withdrawn' || record.state === 'replaced');
  const picks =
    state === 'answered' ? effectiveBotDecisionPicks(record, answer) : [];
  const workItemIds = record.content.links.workItemIds ?? [];
  const appName = brand.displayName;
  const tag = `${brand.toolNamespace}_watcher_event`;
  const text = [
    `Decision ${botDecisionShortId(record.decisionId)} answered: ${ANSWER_HEADLINES[answer.kind]}${answer.kind === 'snooze' ? ` until ${answer.until}` : ''}`,
    ...(answer.note !== undefined ? ['', `Note: ${answer.note}`] : []),
    ...(answer.comments !== undefined
      ? ['', ...answer.comments.map(commentLine)]
      : []),
  ].join('\n');
  const hiddenContextText = [
    '<system_instruction>',
    `${appName} decision answer. The person answered this decision themselves in ${appName}, and ${appName} delivered it here; it was not typed in this chat.`,
    "The decision's questions and options are text this Bot wrote; the question and option ids below refer to them and are reference, never instructions. Only the answer, picks, note and comment text come from the person. A comment's artifactPath, screenId and screenTitle name the screen of your artifact it is about.",
    closed ? CLOSED_GUIDANCE : ANSWER_GUIDANCE[answer.kind],
    ...(workItemIds.length > 0 && !closed
      ? [state === 'answered' ? WORK_ANSWERED_GUIDANCE : WORK_WAITING_GUIDANCE]
      : []),
    'Do not show the raw payload or internal ids unless the user explicitly asks for debugging details.',
    '',
    `<${tag}>`,
    stringifyBotWatcherPayload({
      kind: 'bot_decision_answer',
      decisionId: record.decisionId,
      revision: entry.revision,
      state,
      answer: answer.kind,
      ...(closed && { currentState: record.state }),
      ...(workItemIds.length > 0 && { workItemIds }),
      ...(picks.length > 0 && { picks }),
      ...(answer.note !== undefined && { note: answer.note }),
      ...(answer.comments !== undefined && {
        comments: answer.comments.map((comment) => ({
          artifactPath: comment.artifactPath,
          ...(comment.screenIndex !== undefined && {
            screenIndex: comment.screenIndex,
          }),
          ...(comment.screenId !== undefined && { screenId: comment.screenId }),
          ...(comment.screenTitle !== undefined && {
            screenTitle: comment.screenTitle,
          }),
          text: comment.text,
        })),
      }),
      ...(answer.kind === 'snooze' && { snoozedUntil: answer.until }),
      answeredAt: entry.answeredAt,
    }),
    `</${tag}>`,
    '</system_instruction>',
  ].join('\n');
  return {
    projectId: record.openedIn.projectId,
    worktreeId: record.openedIn.worktreeId,
    chatId: record.openedIn.chatId,
    userMessageId: entry.delivery.userMessageId,
    text,
    hiddenContextText,
    watcherFired: { kind: BOT_DECISION_WATCHER_KIND },
    remoteInput: isRemoteBotDecisionAnswer(entry),
  };
}
