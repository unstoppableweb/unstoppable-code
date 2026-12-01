import { oneLine, renderFactAnchor, sanitizeModelText } from './model-text';
import {
  basePointsFor,
  deliveryEntryTier,
  perDeliveryImpactPoints,
  type LeaderboardDeliveryEntryRow,
} from '@/lib/telemetry/impact-score';

export type CompletedWorkKind = 'pull-request' | 'work-entry';

export interface CompletedWorkItem {
  index: number;
  kind: CompletedWorkKind;
  title: string;
  completedOn: string;
  repo: string | null;
  ref: string | null;
  url: string | null;
  points: number;
}

export interface CompletedWorkInventory {
  totalCount: number;
  items: CompletedWorkItem[];
}

export interface CompletedTopic {
  title: string;
  blurb: string;
  itemIndexes: number[];
  keyItemIndexes: number[];
}

interface MergedPullRequestInventoryRow {
  title: string;
  mergedAt: Date | string | null;
  additions: number | null;
  deletions: number | null;
  repoName?: string | null;
  prNumber?: number | null;
  prUrl?: string | null;
}

type DeliveryInventoryRow = LeaderboardDeliveryEntryRow;

function utcDay(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().slice(0, 10);
}

function deliveryPointsByEntry(
  entries: DeliveryInventoryRow[],
): Map<DeliveryInventoryRow, number> {
  const byUser = new Map<string, DeliveryInventoryRow[]>();
  for (const entry of entries) {
    const key = entry.userExternalId ?? '__unknown__';
    const current = byUser.get(key) ?? [];
    current.push(entry);
    byUser.set(key, current);
  }
  const result = new Map<DeliveryInventoryRow, number>();
  for (const rows of byUser.values()) {
    for (const [entry, points] of perDeliveryImpactPoints(rows)) {
      result.set(entry, points);
    }
  }
  return result;
}

/** Build the identity-free, chronological source of truth for Completed Work. */
export function buildCompletedWorkInventory(input: {
  mergedPullRequests: readonly MergedPullRequestInventoryRow[];
  coworkDeliveryEntries: readonly DeliveryInventoryRow[];
}): CompletedWorkInventory {
  const substantiveEntries = input.coworkDeliveryEntries.filter(
    (entry) => deliveryEntryTier(entry) === 'substantive',
  );
  const entryPoints = deliveryPointsByEntry(substantiveEntries);
  const unordered: Array<Omit<CompletedWorkItem, 'index'>> = [];

  for (const row of input.mergedPullRequests) {
    if (row.mergedAt === null) continue;
    unordered.push({
      kind: 'pull-request',
      title: row.title,
      completedOn: utcDay(row.mergedAt),
      repo: row.repoName ?? null,
      ref:
        row.repoName && row.prNumber != null
          ? `${row.repoName}#${row.prNumber}`
          : null,
      url: row.prUrl ?? null,
      points: basePointsFor(row.title, row.additions, row.deletions),
    });
  }
  for (const entry of substantiveEntries) {
    unordered.push({
      kind: 'work-entry',
      title: entry.entryLabel,
      completedOn: utcDay(entry.lastSuccessAt),
      repo: null,
      ref: null,
      url: null,
      points: entryPoints.get(entry) ?? 0,
    });
  }

  unordered.sort((a, b) => {
    const byDate = a.completedOn.localeCompare(b.completedOn);
    if (byDate !== 0) return byDate;
    const byKind = a.kind.localeCompare(b.kind);
    if (byKind !== 0) return byKind;
    return a.title.localeCompare(b.title);
  });
  const items = unordered.map((item, offset) => ({
    index: offset + 1,
    ...item,
  }));
  return { totalCount: items.length, items };
}

export interface CompletedCoverageValidation {
  valid: boolean;
  errors: string[];
}

/** Verify exact once-only accounting and topic-local representative items. */
export function validateCompletedCoverage(
  inventory: CompletedWorkInventory,
  topics: readonly CompletedTopic[],
): CompletedCoverageValidation {
  const expected = new Set(inventory.items.map((item) => item.index));
  const seen = new Map<number, number>();
  const outOfRange = new Set<number>();
  const invalidKeys = new Set<number>();
  const duplicateKeys = new Set<number>();
  const invalidKeyTopics: string[] = [];

  for (const topic of topics) {
    const assigned = new Set(topic.itemIndexes);
    for (const index of topic.itemIndexes) {
      if (!expected.has(index)) outOfRange.add(index);
      seen.set(index, (seen.get(index) ?? 0) + 1);
    }
    if (topic.keyItemIndexes.length === 0 || topic.keyItemIndexes.length > 5) {
      invalidKeyTopics.push(topic.title);
    }
    const seenKeys = new Set<number>();
    for (const index of topic.keyItemIndexes) {
      if (seenKeys.has(index)) duplicateKeys.add(index);
      seenKeys.add(index);
      if (!assigned.has(index) || !expected.has(index)) invalidKeys.add(index);
    }
  }

  const missing = [...expected].filter((index) => !seen.has(index));
  const duplicates = [...seen]
    .filter(([, count]) => count > 1)
    .map(([index]) => index);
  const errors: string[] = [];
  if (missing.length > 0) errors.push(`Missing indexes: ${missing.join(', ')}`);
  if (duplicates.length > 0)
    errors.push(`Duplicate indexes: ${duplicates.join(', ')}`);
  if (outOfRange.size > 0)
    errors.push(`Out-of-range indexes: ${[...outOfRange].join(', ')}`);
  if (invalidKeys.size > 0)
    errors.push(
      `Key indexes outside their topic assignment: ${[...invalidKeys].join(', ')}`,
    );
  if (duplicateKeys.size > 0)
    errors.push(`Duplicate key indexes: ${[...duplicateKeys].join(', ')}`);
  if (invalidKeyTopics.length > 0)
    errors.push(`Topics without 1–5 key items: ${invalidKeyTopics.join(', ')}`);
  if (inventory.totalCount > 0 && topics.length === 0)
    errors.push('No completed topics were returned');
  return { valid: errors.length === 0, errors };
}

/** Render the model's grouping while deriving every item and link from facts. */
export function renderCompletedSection(
  inventory: CompletedWorkInventory,
  topics: readonly CompletedTopic[],
): string {
  if (inventory.totalCount === 0) return '- No completed items recorded.';
  const byIndex = new Map(inventory.items.map((item) => [item.index, item]));
  const lines: string[] = [];
  for (const topic of topics) {
    // Topic title/blurb are model-authored and item titles are
    // contributor-authored (merged PR titles), so both are sanitized rather
    // than merely whitespace-collapsed. Without the link strip, a crafted PR
    // title could smuggle an exact GitHub pull-request URL past
    // `GITHUB_PR_URL_PATTERN` and render a live anchor on the authenticated
    // page, or an `![x](...)` embed that fetches for anonymous share viewers.
    lines.push(
      `- **${sanitizeModelText(topic.title)}** — ${sanitizeModelText(topic.blurb)}`,
    );
    // Inventory indexes are assigned oldest-first. The model chooses which
    // representatives to show, but it does not control their presentation
    // order: sorting here keeps every rendered topic chronological even when
    // a valid model response returns its indexes out of order.
    const chronologicalKeyIndexes = [...topic.keyItemIndexes].sort(
      (left, right) => left - right,
    );
    for (const index of chronologicalKeyIndexes) {
      const item = byIndex.get(index);
      if (!item) continue;
      // `ref`/`url` are client-reported telemetry (length-clamped only), NOT
      // Canopy-authored, so they are validated rather than interpolated —
      // `renderFactAnchor` emits nothing unless both match their exact shape.
      const anchor = renderFactAnchor(item.ref, item.url);
      lines.push(
        `  - ${sanitizeModelText(item.title)}${anchor ? ` (${anchor})` : ''}`,
      );
    }
    const remainder = topic.itemIndexes.length - topic.keyItemIndexes.length;
    if (remainder > 0) {
      lines.push(`  - _and ${remainder.toLocaleString('en-US')} more_`);
    }
  }
  return lines.join('\n');
}

/**
 * Default upper bound on bullets the fallback may render. Matches the 1–5
 * key-item contract `validateCompletedCoverage` enforces on the model, so the
 * fallback cannot emit a shape the model itself would be rejected for.
 *
 * Callers with no model in the loop pass `maxKeyItems: null` — see the doc on
 * `completedCoverageFallback`.
 */
const FALLBACK_MAX_KEY_ITEMS = 5;

/**
 * Honest fallback used when the model cannot produce a valid grouping.
 *
 * `itemIndexes` stays the full assignment so coverage remains complete and
 * nothing is silently dropped, while `keyItemIndexes` is capped by default:
 * that path fires precisely when the inventory was large enough that the model
 * failed to group it twice, and promoting every index to a key item turned a
 * 400-item month into a 400-bullet body — the flat list this section exists to
 * replace. The remainder is accounted for by `renderCompletedSection`'s
 * "and N more". The highest-impact items are chosen as the representatives,
 * then restored to chronological order so the bullets still read oldest-first.
 *
 * `maxKeyItems: null` disables the cap for callers where that reasoning does
 * NOT apply — specifically `generateDeterministicDigestNarrative`, which runs
 * when org model policy blocks every configured model. There is no model there
 * to have failed, and capping it would hand the model-policy/ZDR segment a
 * five-bullet summary of a whole month: the very failure mode this section
 * exists to eliminate.
 */
export function completedCoverageFallback(
  inventory: CompletedWorkInventory,
  options: { maxKeyItems?: number | null } = {},
): CompletedTopic[] {
  if (inventory.totalCount === 0) return [];
  const indexes = inventory.items.map((item) => item.index);
  const maxKeyItems =
    options.maxKeyItems === undefined
      ? FALLBACK_MAX_KEY_ITEMS
      : options.maxKeyItems;
  if (maxKeyItems === null) {
    return [
      {
        title: 'Completed',
        blurb: 'All completed work recorded for the period',
        itemIndexes: indexes,
        keyItemIndexes: indexes,
      },
    ];
  }
  const keyItemIndexes = [...inventory.items]
    .sort((a, b) => b.points - a.points || a.index - b.index)
    .slice(0, maxKeyItems)
    .map((item) => item.index)
    .sort((a, b) => a - b);
  return [
    {
      title: 'Completed',
      blurb: 'All completed work recorded for the period',
      itemIndexes: indexes,
      keyItemIndexes,
    },
  ];
}

/** Prompt-safe inventory: intentionally excludes points, URLs, and identity. */
export function renderCompletedInventoryPrompt(
  inventory: CompletedWorkInventory,
): string {
  const lines = inventory.items.map((item) => {
    const ref =
      item.ref ?? (item.kind === 'work-entry' ? 'cowork' : 'pull request');
    return `${item.index}. ${item.completedOn} · ${ref} · ${oneLine(item.title)}`;
  });
  return [
    `Completed items (N=${inventory.totalCount}, chronological, oldest first):`,
    ...(lines.length > 0 ? lines : ['(none)']),
  ].join('\n');
}
