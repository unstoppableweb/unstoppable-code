import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactKind } from '@canopy/protocol/shared-artifacts';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { isSharedArtifactEffectivelyPublic } from './shared-artifact-view-model';

/**
 * Pure derivations for the Artifacts gallery (CAN-8227). The server decides
 * access and permissions; nothing here re-derives policy.
 */

export type ArtifactsGalleryTab = 'all' | 'yours' | 'sharedWithYou';
export type ArtifactsGalleryLayout = 'grid' | 'list';

/** One artifact in the gallery, and which list it came from. */
export interface ArtifactsGalleryItem {
  readonly artifact: SharedArtifact;
  /** From the "mine" list: the caller's own artifact. */
  readonly yours: boolean;
}

/**
 * Who can open an artifact, as its Share icon shows it: a lock while it is
 * shared with nobody, people for a team, a building for the organization and
 * a globe while its public link is live.
 */
export type ArtifactAudience = 'notShared' | 'team' | 'organization' | 'public';

export function artifactAudience(
  artifact: Pick<
    SharedArtifact,
    'shareScope' | 'public' | 'publicSharingAllowed' | 'takedown'
  >,
): ArtifactAudience {
  if (isSharedArtifactEffectivelyPublic(artifact)) return 'public';
  if (artifact.shareScope === 'team') return 'team';
  if (artifact.shareScope === 'organization') return 'organization';
  return 'notShared';
}

/** Kept current by an automation's scheduled republish (CAN-8019). */
export function isArtifactUpdatedAutomatically(
  artifact: Pick<SharedArtifact, 'latestRevision'>,
): boolean {
  return artifact.latestRevision.republish !== undefined;
}

/**
 * Both lists as one, newest first, in the server's own order (last change,
 * then id, both descending). An artifact in both keeps its "mine" row, since
 * that is the one with the owner's counts and actions.
 */
export function mergeArtifactLists(
  mine: readonly SharedArtifact[],
  sharedWithMe: readonly SharedArtifact[],
): readonly ArtifactsGalleryItem[] {
  const seen = new Set<string>();
  const items: ArtifactsGalleryItem[] = [];
  for (const artifact of mine) {
    if (seen.has(artifact.id)) continue;
    seen.add(artifact.id);
    items.push({ artifact, yours: true });
  }
  for (const artifact of sharedWithMe) {
    if (seen.has(artifact.id)) continue;
    seen.add(artifact.id);
    items.push({ artifact, yours: false });
  }
  return items.sort((left, right) =>
    compareListOrder(left.artifact, right.artifact),
  );
}

/** Negative when `left` comes first in a list: newer, then the greater id. */
function compareListOrder(
  left: Pick<SharedArtifact, 'id' | 'updatedAt'>,
  right: Pick<SharedArtifact, 'id' | 'updatedAt'>,
): number {
  const byTime = timeOf(right.updatedAt) - timeOf(left.updatedAt);
  if (byTime !== 0) return byTime;
  if (left.id === right.id) return 0;
  return left.id < right.id ? 1 : -1;
}

/** One list's loaded page state, as the gallery's order needs it. */
export interface ArtifactsGalleryLoadedList {
  /** Every artifact loaded so far, in the server's order. */
  readonly artifacts: readonly SharedArtifact[];
  /** More pages follow. */
  readonly hasMore: boolean;
}

/**
 * The merged rows whose place can't change on Load more (CAN-8232). Each
 * list pages on its own, so an unloaded artifact of one list can be newer
 * than a loaded artifact of the other. A row shows only once it sorts ahead
 * of the last loaded artifact of every list in `lists` that has more pages;
 * the rest wait for the next page, so Load more only ever adds rows below
 * the ones already shown. A row changed from this page (newer) is shown.
 */
export function settledArtifacts(
  items: readonly ArtifactsGalleryItem[],
  lists: readonly ArtifactsGalleryLoadedList[],
): readonly ArtifactsGalleryItem[] {
  const floors = lists.flatMap((list) => {
    const last = list.artifacts[list.artifacts.length - 1];
    return list.hasMore && last !== undefined ? [last] : [];
  });
  if (floors.length === 0) return items;
  return items.filter((item) =>
    floors.every((floor) => compareListOrder(item.artifact, floor) <= 0),
  );
}

function timeOf(iso: string): number {
  const time = new Date(iso).getTime();
  return Number.isNaN(time) ? 0 : time;
}

export interface ArtifactsGalleryFilters {
  readonly tab: ArtifactsGalleryTab;
  readonly query: string;
  /** Null shows every kind. */
  readonly kind: SharedArtifactKind | null;
}

/** Whether a search or the kind filter is narrowing the current tab. */
export function artifactsGalleryNarrowed(
  filters: Pick<ArtifactsGalleryFilters, 'query' | 'kind'>,
): boolean {
  return filters.query.trim() !== '' || filters.kind !== null;
}

function inTab(item: ArtifactsGalleryItem, tab: ArtifactsGalleryTab): boolean {
  if (tab === 'yours') return item.yours;
  if (tab === 'sharedWithYou') return !item.yours;
  return true;
}

/** The rows of one tab, before any search or filter. */
export function artifactsInTab(
  items: readonly ArtifactsGalleryItem[],
  tab: ArtifactsGalleryTab,
): readonly ArtifactsGalleryItem[] {
  return items.filter((item) => inTab(item, tab));
}

/**
 * The rows a tab shows for a search and a kind. The search matches the
 * title and, on artifacts shared with you, the author's name, ignoring case.
 */
export function filterArtifacts(
  items: readonly ArtifactsGalleryItem[],
  filters: ArtifactsGalleryFilters,
): readonly ArtifactsGalleryItem[] {
  const query = filters.query.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (!inTab(item, filters.tab)) return false;
    if (filters.kind !== null && item.artifact.kind !== filters.kind)
      return false;
    if (query === '') return true;
    const haystack = [
      item.artifact.title,
      item.yours ? null : artifactAuthorName(item.artifact),
    ];
    return haystack.some(
      (text) => text !== null && text.toLocaleLowerCase().includes(query),
    );
  });
}

/**
 * Who made an artifact shared with you: the person who created it, else its
 * owner's name. Null when neither is known.
 */
export function artifactAuthorName(
  artifact: Pick<SharedArtifact, 'createdBy' | 'owner'>,
): string | null {
  for (const candidate of [artifact.createdBy.name, artifact.owner.name]) {
    const name = candidate?.trim();
    if (name !== undefined && name !== '') return name;
  }
  return null;
}

/** The owner's name for a team or organization audience, else null. */
export function artifactAudienceName(
  artifact: Pick<SharedArtifact, 'owner' | 'shareScope'>,
): string | null {
  if (artifact.shareScope === 'private') return null;
  const name = artifact.owner.name?.trim();
  return name === undefined || name === '' ? null : name;
}

const RELATIVE_UNITS: readonly {
  readonly unit: Intl.RelativeTimeFormatUnit;
  readonly seconds: number;
}[] = [
  { unit: 'year', seconds: 365 * 24 * 60 * 60 },
  { unit: 'month', seconds: 30 * 24 * 60 * 60 },
  { unit: 'week', seconds: 7 * 24 * 60 * 60 },
  { unit: 'day', seconds: 24 * 60 * 60 },
  { unit: 'hour', seconds: 60 * 60 },
  { unit: 'minute', seconds: 60 },
];

/**
 * How long ago `iso` was, in words ("5 minutes ago", "yesterday"). Under a
 * minute, and for an invalid or future time, it reads "just now".
 */
export function formatArtifactRelativeTime(iso: string, now: number): string {
  const then = new Date(iso).getTime();
  const elapsed = Math.floor((now - then) / 1000);
  if (Number.isNaN(then) || elapsed < 60)
    return SHARED_ARTIFACT_COPY.galleryJustNow;
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const { unit, seconds } of RELATIVE_UNITS) {
    if (elapsed >= seconds)
      return format.format(-Math.floor(elapsed / seconds), unit);
  }
  return SHARED_ARTIFACT_COPY.galleryJustNow;
}
