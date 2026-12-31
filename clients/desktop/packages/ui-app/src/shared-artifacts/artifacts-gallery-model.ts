import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactAnyKind } from '@canopy/protocol/shared-artifacts';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { isSharedArtifactEffectivelyPublic } from './shared-artifact-view-model';

export type ArtifactsGalleryTab = 'all' | 'yours' | 'sharedWithYou';
export type ArtifactsGalleryLayout = 'grid' | 'list';

export interface ArtifactsGalleryItem {
  readonly artifact: AnySharedArtifact;
  readonly yours: boolean;
}

export type ArtifactAudience = 'notShared' | 'team' | 'organization' | 'public';

export function artifactAudience(
  artifact: Pick<
    AnySharedArtifact,
    'shareScope' | 'public' | 'publicSharingAllowed' | 'takedown'
  >,
): ArtifactAudience {
  if (isSharedArtifactEffectivelyPublic(artifact)) return 'public';
  if (artifact.shareScope === 'team') return 'team';
  if (artifact.shareScope === 'organization') return 'organization';
  return 'notShared';
}

export function isArtifactUpdatedAutomatically(
  artifact: AnySharedArtifact,
): boolean {
  return (
    artifact.kind !== 'live' && artifact.latestRevision.republish !== undefined
  );
}

export function mergeArtifactLists(
  mine: readonly AnySharedArtifact[],
  sharedWithMe: readonly AnySharedArtifact[],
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

function compareListOrder(
  left: Pick<AnySharedArtifact, 'id' | 'updatedAt'>,
  right: Pick<AnySharedArtifact, 'id' | 'updatedAt'>,
): number {
  const byTime = timeOf(right.updatedAt) - timeOf(left.updatedAt);
  if (byTime !== 0) return byTime;
  if (left.id === right.id) return 0;
  return left.id < right.id ? 1 : -1;
}

export interface ArtifactsGalleryLoadedList {
  readonly artifacts: readonly AnySharedArtifact[];
  readonly hasMore: boolean;
}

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
  readonly kind: SharedArtifactAnyKind | null;
}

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

export function artifactsInTab(
  items: readonly ArtifactsGalleryItem[],
  tab: ArtifactsGalleryTab,
): readonly ArtifactsGalleryItem[] {
  return items.filter((item) => inTab(item, tab));
}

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

export function artifactAuthorName(
  artifact: Pick<AnySharedArtifact, 'createdBy' | 'owner'>,
): string | null {
  for (const candidate of [artifact.createdBy.name, artifact.owner.name]) {
    const name = candidate?.trim();
    if (name !== undefined && name !== '') return name;
  }
  return null;
}

export function artifactAudienceName(
  artifact: Pick<AnySharedArtifact, 'owner' | 'shareScope'>,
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
