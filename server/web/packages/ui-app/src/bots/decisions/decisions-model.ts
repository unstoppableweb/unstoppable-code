import { resolveWorktreeReference } from '@canopy/protocol/worktree-reference';
import type {
  BotDecisionAnswer,
  BotDecisionAnswerEntry,
  BotDecisionComment,
  BotDecisionContent,
  BotDecisionPick,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';

export type DecisionPicks = Readonly<Record<string, string>>;

export type DecisionTab = 'open' | 'answered';

export interface DecisionGroups {
  readonly waiting: readonly BotDecisionView[];
  readonly held: readonly BotDecisionView[];
  readonly snoozed: readonly BotDecisionView[];
}

export function decisionIsSnoozed(
  decision: BotDecisionView,
  now: number,
): boolean {
  if (decision.state !== 'open' || decision.snoozedUntil === null) return false;
  const until = Date.parse(decision.snoozedUntil);
  return Number.isFinite(until) && until > now;
}

export function decisionIsAnswerable(decision: BotDecisionView): boolean {
  return decision.state === 'open' || decision.state === 'held';
}

export function nextSnoozeEnd(
  decisions: readonly BotDecisionView[],
  now: number,
): number | null {
  let next: number | null = null;
  for (const decision of decisions) {
    if (!decisionIsSnoozed(decision, now) || decision.snoozedUntil === null)
      continue;
    const until = Date.parse(decision.snoozedUntil);
    if (next === null || until < next) next = until;
  }
  return next;
}

function byOpenedOldestFirst(
  left: BotDecisionView,
  right: BotDecisionView,
): number {
  return left.openedAt.localeCompare(right.openedAt);
}

export function groupOpenDecisions(
  decisions: readonly BotDecisionView[],
  now: number,
): DecisionGroups {
  const waiting: BotDecisionView[] = [];
  const held: BotDecisionView[] = [];
  const snoozed: BotDecisionView[] = [];
  for (const decision of decisions) {
    if (!decisionIsAnswerable(decision)) continue;
    if (decision.state === 'held') held.push(decision);
    else if (decisionIsSnoozed(decision, now)) snoozed.push(decision);
    else waiting.push(decision);
  }
  return {
    waiting: waiting.sort(byOpenedOldestFirst),
    held: held.sort(byOpenedOldestFirst),
    snoozed: snoozed.sort(byOpenedOldestFirst),
  };
}

export function answeredDecisions(
  decisions: readonly BotDecisionView[],
): BotDecisionView[] {
  return decisions
    .filter((decision) => !decisionIsAnswerable(decision))
    .sort((left, right) =>
      (right.closedAt ?? right.updatedAt).localeCompare(
        left.closedAt ?? left.updatedAt,
      ),
    );
}

export function waitingDecisionCount(
  decisions: readonly BotDecisionView[],
  now: number,
): number {
  return groupOpenDecisions(decisions, now).waiting.length;
}

export function decisionBotIds(
  decisions: readonly BotDecisionView[],
): string[] {
  return [...new Set(decisions.map((decision) => decision.botId))];
}

export function filterDecisionsByBot<T extends BotDecisionView>(
  decisions: readonly T[],
  botId: string | null,
): readonly T[] {
  return botId === null
    ? decisions
    : decisions.filter((decision) => decision.botId === botId);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function waitedMsNow(decision: BotDecisionView, now: number): number {
  if (decision.closedAt !== null) return decision.waitedMs;
  const opened = Date.parse(decision.openedAt);
  return Number.isFinite(opened) ? Math.max(0, now - opened) : 0;
}

export function formatDuration(ms: number): string | null {
  if (ms < MINUTE) return null;
  if (ms < HOUR) return `${String(Math.floor(ms / MINUTE))}m`;
  if (ms < DAY) return `${String(Math.floor(ms / HOUR))}h`;
  return `${String(Math.floor(ms / DAY))}d`;
}

export function recommendedPicks(content: BotDecisionContent): DecisionPicks {
  const picks: Record<string, string> = {};
  for (const question of content.questions) {
    const recommended =
      question.options.find((option) => option.recommended === true) ??
      question.options[0];
    if (recommended !== undefined) picks[question.id] = recommended.id;
  }
  return picks;
}

export function changedPicks(
  content: BotDecisionContent,
  picks: DecisionPicks,
): BotDecisionPick[] {
  const recommended = recommendedPicks(content);
  return content.questions.flatMap((question) => {
    const optionId = picks[question.id];
    return optionId !== undefined && optionId !== recommended[question.id]
      ? [{ questionId: question.id, optionId }]
      : [];
  });
}

export interface AnswerExtras {
  readonly note: string;
  readonly comments: readonly BotDecisionComment[];
}

function extras(input: AnswerExtras): {
  note?: string;
  comments?: BotDecisionComment[];
} {
  const note = input.note.trim();
  return {
    ...(note.length === 0 ? {} : { note }),
    ...(input.comments.length === 0 ? {} : { comments: [...input.comments] }),
  };
}

export function approveRecommendedAnswer(
  input: AnswerExtras,
): BotDecisionAnswer {
  return { kind: 'approve_recommended', ...extras(input) };
}

export function approveChangesAnswer(
  content: BotDecisionContent,
  picks: DecisionPicks,
  input: AnswerExtras,
): BotDecisionAnswer | null {
  const changed = changedPicks(content, picks);
  return changed.length === 0
    ? null
    : { kind: 'approve_with_changes', picks: changed, ...extras(input) };
}

export function holdAnswer(input: AnswerExtras): BotDecisionAnswer {
  return { kind: 'hold', ...extras(input) };
}

export function snoozeAnswer(
  until: number,
  input: AnswerExtras,
): BotDecisionAnswer {
  return {
    kind: 'snooze',
    until: new Date(until).toISOString(),
    ...extras(input),
  };
}

export const SNOOZE_CHOICES = ['hour', 'evening', 'tomorrow', 'week'] as const;
export type SnoozeChoice = (typeof SNOOZE_CHOICES)[number];

export function snoozeUntil(choice: SnoozeChoice, now: number): number {
  const at = new Date(now);
  switch (choice) {
    case 'hour':
      return now + HOUR;
    case 'evening': {
      at.setHours(17, 0, 0, 0);
      return at.getTime() > now + 30 * MINUTE ? at.getTime() : now + 4 * HOUR;
    }
    case 'tomorrow': {
      at.setDate(at.getDate() + 1);
      at.setHours(9, 0, 0, 0);
      return at.getTime();
    }
    case 'week': {
      const daysToMonday = (8 - at.getDay()) % 7 || 7;
      at.setDate(at.getDate() + daysToMonday);
      at.setHours(9, 0, 0, 0);
      return at.getTime();
    }
  }
}

export function latestAnswer(
  decision: BotDecisionView,
): BotDecisionAnswerEntry | null {
  return decision.answers[decision.answers.length - 1] ?? null;
}

export function hasUndeliveredAnswer(decision: BotDecisionView): boolean {
  return decision.answers.some(
    (entry) => entry.delivery.state === 'undeliverable',
  );
}

const PULL_REQUEST_PATH =
  /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)\/?$/;

export function pullRequestLink(
  url: string,
): { readonly href: string; readonly label: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  )
    return null;
  const match = PULL_REQUEST_PATH.exec(parsed.pathname);
  if (match === null) return null;
  const [, owner, repo, number] = match;
  if (owner === undefined || repo === undefined || number === undefined)
    return null;
  return { href: parsed.toString(), label: `${owner}/${repo}#${number}` };
}

const TICKET_IDENTIFIER = /\/issue\/([A-Z][A-Z0-9]{0,9}-\d{1,7})(?:\/|$)/;

export function ticketLabel(link: {
  readonly url: string;
  readonly label?: string | undefined;
}): string {
  try {
    const parsed = new URL(link.url);
    if (link.label !== undefined) return `${link.label} (${parsed.hostname})`;
    return TICKET_IDENTIFIER.exec(parsed.pathname)?.[1] ?? parsed.hostname;
  } catch {
    return link.label ?? link.url;
  }
}

export function decisionSubject(decision: BotDecisionView): string {
  const { ticket } = decision.content.links;
  const identifier =
    ticket === undefined ? undefined : TICKET_IDENTIFIER.exec(ticket.url)?.[1];
  return identifier ?? `“${decision.content.title}”`;
}

export function fileName(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}

export function decisionShortId(decisionId: string): string {
  const prefix = 'bot_decision_';
  return decisionId.startsWith(prefix)
    ? decisionId.slice(prefix.length, prefix.length + 8)
    : decisionId.slice(0, 8);
}

export function nextDecisionId(
  ordered: readonly BotDecisionView[],
  afterId: string,
): string | null {
  const at = ordered.findIndex((decision) => decision.decisionId === afterId);
  const next =
    ordered[at + 1] ??
    ordered.find((decision) => decision.decisionId !== afterId);
  return next?.decisionId ?? null;
}

export function decisionWaitsForPerson(
  decision: BotDecisionView,
  now: number,
): boolean {
  return decision.state === 'open' && !decisionIsSnoozed(decision, now);
}

export function waitingDecisionsByBot(
  decisions: readonly BotDecisionView[],
  now: number,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const decision of decisions)
    if (decisionWaitsForPerson(decision, now))
      counts.set(decision.botId, (counts.get(decision.botId) ?? 0) + 1);
  return counts;
}

export type DecisionWorktreeLink = NonNullable<
  BotDecisionView['content']['links']['worktree']
>;

export interface DecisionWorktreeRow {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly names: readonly string[];
}

export function waitingDecisionWorktreeLinks(
  decisions: readonly BotDecisionView[],
  now: number,
): readonly DecisionWorktreeLink[] {
  const links: DecisionWorktreeLink[] = [];
  for (const decision of decisions) {
    const worktree = decision.content.links.worktree;
    if (worktree !== undefined && decisionWaitsForPerson(decision, now))
      links.push(worktree);
  }
  return links;
}

export function decisionLinksWorktree(
  links: readonly DecisionWorktreeLink[],
  row: DecisionWorktreeRow,
): boolean {
  const rows = (row.names.length > 0 ? row.names : [row.worktreeId]).map(
    (displayName) => ({ uuid: row.worktreeId, displayName }),
  );
  return links.some(
    (link) =>
      link.projectId === row.projectId &&
      (link.taskId === row.worktreeId ||
        resolveWorktreeReference(rows, link.taskId).kind === 'match'),
  );
}

export interface DecisionChat extends DecisionWorktreeRow {
  readonly chatId: string;
}

export function decisionBelongsToChat(
  decision: BotDecisionView,
  chat: DecisionChat,
): boolean {
  const { openedIn } = decision;
  const { worktree } = decision.content.links;
  return (
    (openedIn.projectId === chat.projectId &&
      openedIn.worktreeId === chat.worktreeId &&
      openedIn.chatId === chat.chatId) ||
    (worktree !== undefined && decisionLinksWorktree([worktree], chat))
  );
}

export function recommendedOptionLabel(
  content: BotDecisionContent,
): string | null {
  const [question] = content.questions;
  if (question === undefined || content.questions.length !== 1) return null;
  return (
    question.options.find((option) => option.recommended === true)?.label ??
    null
  );
}
