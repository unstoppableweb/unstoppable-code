import { extractTicketIds, IMPACT_WEIGHTS } from '@/lib/telemetry/impact-score';
import { renderFactAnchor, sanitizeModelText } from './model-text';
import type {
  CompletedTopic,
  CompletedWorkInventory,
  CompletedWorkItem,
} from './completed-work';

const HIGH_IMPACT_GATES = {
  minShare: 0.2,
  minMedianMultiple: 1.5,
  maxLinkedItems: 3,
} as const;

export interface ScoredCompletedTopic {
  topic: CompletedTopic;
  points: number;
  items: CompletedWorkItem[];
  distinctDays: number;
  distinctRepos: number;
}

function scoreTopic(
  byIndex: ReadonlyMap<number, CompletedWorkItem>,
  topic: CompletedTopic,
): ScoredCompletedTopic {
  const items = topic.itemIndexes.flatMap((index) => {
    const item = byIndex.get(index);
    return item ? [item] : [];
  });
  const repos = new Set(
    items.flatMap((item) => (item.repo === null ? [] : [item.repo])),
  );
  const linkage = items.filter(
    (item) => extractTicketIds(item.title).length > 0,
  ).length;
  return {
    topic,
    items,
    points:
      items.reduce((sum, item) => sum + item.points, 0) +
      IMPACT_WEIGHTS.linkageBonus * linkage +
      (repos.size >= 2 ? IMPACT_WEIGHTS.crossRepoBonus : 0),
    distinctDays: new Set(items.map((item) => item.completedOn)).size,
    distinctRepos: repos.size,
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

/** Select at most one clearly dominant, substantive model-produced theme. */
export function selectHighImpactTopic(
  inventory: CompletedWorkInventory,
  topics: readonly CompletedTopic[],
): ScoredCompletedTopic | null {
  if (topics.length === 0) return null;
  // Built once here rather than per topic: `scoreTopic` used to rebuild it on
  // every call, making selection O(items × topics).
  const byIndex = new Map(inventory.items.map((item) => [item.index, item]));
  const scored = topics.map((topic) => scoreTopic(byIndex, topic));
  const total = scored.reduce((sum, topic) => sum + topic.points, 0);
  if (total <= 0) return null;
  const medianPoints = median(scored.map((topic) => topic.points));
  const eligible = scored.filter((candidate) => {
    const substantive =
      candidate.items.length >= 2 ||
      (candidate.items.length === 1 &&
        candidate.items[0].points >= IMPACT_WEIGHTS.feat.high);
    return (
      substantive &&
      candidate.points >= total * HIGH_IMPACT_GATES.minShare &&
      // With a single topic the median IS the candidate's own score, so the
      // median multiple can never hold and a lone topic could never headline
      // however much work it contained. Gate that case on absolute points
      // instead, so a lone topic of ten major PRs qualifies just as a lone
      // topic holding one major PR does.
      (scored.length === 1
        ? candidate.points >= IMPACT_WEIGHTS.feat.high
        : candidate.points >=
          medianPoints * HIGH_IMPACT_GATES.minMedianMultiple)
    );
  });
  eligible.sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    if (b.distinctDays !== a.distinctDays)
      return b.distinctDays - a.distinctDays;
    if (b.distinctRepos !== a.distinctRepos)
      return b.distinctRepos - a.distinctRepos;
    return (
      (a.topic.itemIndexes[0] ?? Infinity) -
      (b.topic.itemIndexes[0] ?? Infinity)
    );
  });
  return eligible[0] ?? null;
}

function plural(
  count: number,
  singular: string,
  pluralValue = `${singular}s`,
): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? singular : pluralValue}`;
}

/** Render counts, dates, and hrefs exclusively from the deterministic inventory. */
export function renderHighImpactSection(
  selected: ScoredCompletedTopic,
): string {
  const prs = selected.items.filter((item) => item.kind === 'pull-request');
  const entries = selected.items.filter((item) => item.kind === 'work-entry');
  const kinds = [
    ...(prs.length > 0 ? [plural(prs.length, 'merged PR')] : []),
    ...(entries.length > 0
      ? [plural(entries.length, 'Work Entry', 'Work Entries')]
      : []),
  ].join(' and ');
  const dates = selected.items
    .map((item) => item.completedOn)
    .sort((a, b) => a.localeCompare(b));
  const dateSpan =
    dates[0] === dates[dates.length - 1]
      ? dates[0]
      : `${dates[0]} → ${dates[dates.length - 1]}`;
  const repoCopy =
    selected.distinctRepos > 0
      ? ` across ${plural(selected.distinctRepos, 'repo')}`
      : '';
  const links = [...selected.items]
    .sort((a, b) => b.points - a.points || a.index - b.index)
    // Same validation as the Completed section: `ref`/`url` come from
    // client-reported telemetry, so an unvalidated interpolation let a `)` in
    // `prUrl` close the link early and append attacker-chosen markdown.
    // `renderFactAnchor` returns '' for anything that is not exactly a GitHub
    // pull-request URL plus an `owner/repo#123` label.
    .map((item) => renderFactAnchor(item.ref, item.url))
    .filter((anchor) => anchor.length > 0)
    .slice(0, HIGH_IMPACT_GATES.maxLinkedItems);
  return [
    '## High impact work',
    // Model-authored, so sanitized exactly like the Completed section: a raw
    // title could otherwise smuggle a live link, an image embed, or (because
    // this path previously did not even collapse whitespace) a `\n\n## ...`
    // sequence that injects a fabricated heading into the stored body.
    `**${sanitizeModelText(selected.topic.title)}** — ${sanitizeModelText(selected.topic.blurb)}`,
    `${kinds}${repoCopy}, ${dateSpan}.`,
    ...(links.length > 0 ? [`(${links.join(', ')})`] : []),
  ].join('\n\n');
}
