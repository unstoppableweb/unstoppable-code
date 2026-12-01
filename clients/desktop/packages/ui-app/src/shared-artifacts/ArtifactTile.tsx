'use client';

import { useEffect, useState, type JSX, type ReactNode } from 'react';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactKind } from '@canopy/protocol/shared-artifacts';
import {
  Badge,
  ControlButton,
  Surface,
  Tooltip,
} from '@canopy/ui-shared/components';
import { FileTypeIcon } from '@canopy/ui-shared/icons';
import {
  BuildingIcon,
  GlobeIcon,
  LayoutWindowIcon,
  Lock,
  Users,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  WorkflowsRowMenu,
  type WorkflowsRowMenuItem,
} from '../workflows/workflows-controls';
import type { ArtifactPosterCache } from './artifact-posters';
import { useNearViewport } from './use-near-viewport';
import {
  artifactAudience,
  artifactAudienceName,
  artifactAuthorName,
  formatArtifactRelativeTime,
  isArtifactUpdatedAutomatically,
  type ArtifactAudience,
  type ArtifactsGalleryItem,
  type ArtifactsGalleryLayout,
} from './artifacts-gallery-model';
import {
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_KIND_LABELS,
} from './shared-artifact-copy';
import { isSharedArtifactPublicLinkPaused } from './shared-artifact-view-model';

/**
 * A stand-in file name per kind, so the placeholder thumbnail draws that
 * kind's file type icon (docs/design/icons.md#file-types). A site is a
 * folder of pages, so it takes the window glyph instead.
 */
const PLACEHOLDER_FILE_NAMES: Readonly<
  Record<Exclude<SharedArtifactKind, 'site'>, string>
> = {
  html: 'index.html',
  markdown: 'notes.md',
  image: 'image.png',
  pdf: 'document.pdf',
};

/** How far outside the viewport a tile starts reading its poster. */
const POSTER_LOAD_MARGIN = '400px';

/**
 * The poster's blob URL once the tile is near the viewport (CAN-8231), or
 * null: no poster on the latest revision, a host that reads none, or a read
 * that failed.
 */
function useArtifactPosterUrl(
  posters: ArtifactPosterCache | null,
  artifact: SharedArtifact,
  element: HTMLElement | null,
): string | null {
  const near = useNearViewport(element, POSTER_LOAD_MARGIN);
  const sha256 = artifact.latestRevision.poster?.sha256 ?? null;
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly url: string | null;
  } | null>(null);
  const key = sha256 === null ? null : `${artifact.id}:${sha256}`;
  useEffect(() => {
    if (!near || posters === null || sha256 === null || key === null) return;
    const lease = posters.acquire(artifact.id, sha256);
    let current = true;
    void lease.url.then((url) => {
      if (current) setLoaded({ key, url });
    });
    return (): void => {
      current = false;
      lease.release();
    };
  }, [near, posters, artifact.id, sha256, key]);
  return loaded !== null && loaded.key === key ? loaded.url : null;
}

/**
 * The tile's thumbnail: the revision's poster when the host reads posters
 * and one was captured at publish time (CAN-8231), else its kind's
 * placeholder, which also stands in while the poster loads and when it
 * fails.
 */
function ArtifactThumbnail({
  artifact,
  layout,
  posters,
}: {
  readonly artifact: SharedArtifact;
  readonly layout: ArtifactsGalleryLayout;
  readonly posters: ArtifactPosterCache | null;
}): JSX.Element {
  const { kind } = artifact;
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const url = useArtifactPosterUrl(posters, artifact, box);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const poster = url !== null && url !== failedUrl ? url : null;
  const glyph =
    kind === 'site' ? (
      <LayoutWindowIcon
        size={layout === 'grid' ? '2xl' : 'lg'}
        aria-hidden="true"
        className="fg-tertiary"
      />
    ) : (
      <FileTypeIcon
        filename={PLACEHOLDER_FILE_NAMES[kind]}
        size={layout === 'grid' ? '2xl' : 'lg'}
      />
    );
  // The box sizes the well (16:9 in the grid, a 40px square in the list);
  // the well fills it. A poster covers the box from its top, where a page's
  // first screen starts, positioned so its own size never sizes the tile.
  return (
    <div
      ref={setBox}
      aria-hidden="true"
      className={layout === 'grid' ? 'aspect-video w-full' : 'size-10 shrink-0'}
      data-testid="artifact-tile-thumbnail"
      data-kind={kind}
      data-poster={poster === null ? 'placeholder' : 'image'}
    >
      <Surface
        variant="well"
        size="small"
        extent="parent"
        className="relative flex w-full items-center justify-center overflow-hidden"
      >
        {poster === null ? (
          glyph
        ) : (
          // The poster shows the artifact's content: blocked in replay.
          <img
            src={poster}
            alt=""
            draggable={false}
            className={`${REPLAY_BLOCK_CLASS} absolute inset-0 size-full object-cover object-top`}
            data-testid="artifact-tile-poster"
            onError={(): void => setFailedUrl(poster)}
          />
        )}
      </Surface>
    </div>
  );
}

/** The Share icon's glyph per audience (CAN-8222, section 4). */
const AUDIENCE_GLYPHS: Readonly<Record<ArtifactAudience, JSX.Element>> = {
  notShared: <Lock size="sm" aria-hidden="true" className="fg-tertiary" />,
  team: <Users size="sm" aria-hidden="true" className="fg-tertiary" />,
  organization: (
    <BuildingIcon size="sm" aria-hidden="true" className="fg-tertiary" />
  ),
  public: <GlobeIcon size="sm" aria-hidden="true" className="fg-tertiary" />,
};

/** Who can open the artifact, in words, for the icon's tooltip and name. */
export function artifactAudienceLabel(
  item: ArtifactsGalleryItem,
  audience: ArtifactAudience,
): string {
  if (audience === 'public') return SHARED_ARTIFACT_COPY.audiencePublic;
  if (audience === 'notShared') return SHARED_ARTIFACT_COPY.audienceNotShared;
  const name = artifactAudienceName(item.artifact);
  if (name !== null) return SHARED_ARTIFACT_COPY.audienceSharedWith(name);
  return audience === 'team'
    ? SHARED_ARTIFACT_COPY.audienceTeam
    : SHARED_ARTIFACT_COPY.audienceOrganization;
}

function AudienceMark({
  item,
}: {
  readonly item: ArtifactsGalleryItem;
}): JSX.Element {
  const audience = artifactAudience(item.artifact);
  const label = artifactAudienceLabel(item, audience);
  return (
    // The label can name a team or organization; the tooltip renders in a
    // portal outside the tile's mask.
    <Tooltip label={label} className="pointer-events-auto" replayBlock>
      <span
        role="img"
        aria-label={label}
        className="inline-flex shrink-0"
        data-testid="artifact-tile-audience"
        data-audience={audience}
      >
        {AUDIENCE_GLYPHS[audience]}
      </span>
    </Tooltip>
  );
}

/** The quiet line under the title: the kind and how long ago it changed. */
function ArtifactFacts({
  item,
  now,
}: {
  readonly item: ArtifactsGalleryItem;
  readonly now: number;
}): JSX.Element {
  const { artifact } = item;
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs fg-tertiary">
      <span className="shrink-0" data-testid="artifact-tile-kind">
        {SHARED_ARTIFACT_KIND_LABELS[artifact.kind]}
      </span>
      {artifact.kind === 'site' &&
        artifact.latestRevision.pageCount !== undefined && (
          <>
            <span aria-hidden="true">·</span>
            <span
              className="shrink-0 tabular-nums"
              data-testid="artifact-tile-pages"
            >
              {SHARED_ARTIFACT_COPY.galleryPageCount(
                artifact.latestRevision.pageCount,
              )}
            </span>
          </>
        )}
      <span aria-hidden="true">·</span>
      <span className="min-w-0 truncate" data-testid="artifact-tile-time">
        {formatArtifactRelativeTime(artifact.updatedAt, now)}
      </span>
    </span>
  );
}

/**
 * Who it reaches or who made it, then its state: the owner's view count or,
 * on an artifact shared with you, its author; then taken down, paused or
 * kept updated. Null when there is nothing to say.
 */
function ArtifactDetails({
  item,
  updating,
}: {
  readonly item: ArtifactsGalleryItem;
  readonly updating: boolean;
}): ReactNode {
  const { artifact } = item;
  const author = item.yours ? null : artifactAuthorName(artifact);
  const views =
    item.yours && artifact.viewCounts !== undefined
      ? SHARED_ARTIFACT_COPY.galleryViewCount(artifact.viewCounts.total)
      : null;
  const parts: JSX.Element[] = [];
  if (views !== null)
    parts.push(
      <span
        key="views"
        className="shrink-0 text-xs tabular-nums fg-tertiary"
        data-testid="artifact-tile-views"
      >
        {views}
      </span>,
    );
  if (author !== null)
    parts.push(
      <span
        key="author"
        className={`${REPLAY_BLOCK_CLASS} min-w-0 truncate text-xs fg-tertiary`}
        data-testid="artifact-tile-author"
      >
        {SHARED_ARTIFACT_COPY.galleryByAuthor(author)}
      </span>,
    );
  if (artifact.takedown !== null)
    parts.push(
      <Badge
        key="taken-down"
        tone="warning"
        size="compact"
        data-testid="artifact-tile-taken-down"
      >
        {SHARED_ARTIFACT_COPY.galleryTakenDown}
      </Badge>,
    );
  else if (item.yours && isSharedArtifactPublicLinkPaused(artifact))
    parts.push(
      <Badge
        key="paused"
        tone="warning"
        size="compact"
        data-testid="artifact-tile-paused"
      >
        {SHARED_ARTIFACT_COPY.badgePaused}
      </Badge>,
    );
  if (updating)
    parts.push(
      <Badge
        key="updating"
        tone="neutral"
        size="compact"
        data-testid="artifact-tile-updating"
      >
        {SHARED_ARTIFACT_COPY.galleryUpdatingBadge}
      </Badge>,
    );
  if (isArtifactUpdatedAutomatically(artifact))
    parts.push(
      <Badge
        key="auto"
        tone="info"
        size="compact"
        data-testid="artifact-tile-auto-updated"
      >
        {SHARED_ARTIFACT_COPY.galleryUpdatedAutomatically}
      </Badge>,
    );
  if (parts.length === 0) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {parts}
    </span>
  );
}

export interface ArtifactTileProps {
  readonly item: ArtifactsGalleryItem;
  readonly layout: ArtifactsGalleryLayout;
  /** One clock for every tile, so the list reads against one moment. */
  readonly now: number;
  readonly onOpen: () => void;
  /** The ⋯ menu's rows; none hides the menu. */
  readonly menuItems: readonly WorkflowsRowMenuItem[];
  /** An Update from file or folder is publishing a new revision. */
  readonly updating?: boolean;
  /** Reads posters (CAN-8231); null keeps every tile's placeholder. */
  readonly posters?: ArtifactPosterCache | null;
}

/**
 * One artifact (CAN-8227): its thumbnail (its poster, CAN-8231), title,
 * kind (with a site's page count), age and audience,
 * with the owner's view count or the author's name, as a grid tile or a
 * list row. The whole tile opens the artifact; the ⋯ menu sits above that
 * target, never inside it.
 */
export function ArtifactTile({
  item,
  layout,
  now,
  onOpen,
  menuItems,
  updating = false,
  posters = null,
}: ArtifactTileProps): JSX.Element {
  const { artifact } = item;
  // No artifact id in test ids: session replay records them, and a public
  // artifact's id is its whole link.
  const testId = 'artifact-tile';
  const open = (
    <ControlButton
      presentation="card-open"
      onClick={onOpen}
      aria-label={SHARED_ARTIFACT_COPY.galleryOpenLabel(artifact.title)}
      data-testid={`${testId}-open`}
    />
  );
  const menu = (
    <span className="pointer-events-auto">
      <WorkflowsRowMenu
        label={SHARED_ARTIFACT_COPY.galleryMoreActions(artifact.title)}
        items={menuItems}
        testId={`${testId}-menu-trigger`}
      />
    </span>
  );
  const title = (
    <span
      className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate text-s fg-primary`}
      data-testid="artifact-tile-title"
    >
      {artifact.title}
    </span>
  );

  if (layout === 'list') {
    return (
      <Surface
        variant="card"
        size="small"
        interactive
        // Masks the title and every label built from it (the group, Open and
        // the ⋯ trigger) in session replay.
        replay="mask"
        role="group"
        aria-label={artifact.title}
        className="group relative w-full cursor-pointer"
        data-testid={testId}
        data-layout="list"
      >
        {open}
        <div className="pointer-events-none relative z-10 flex items-center gap-3 px-3 py-2">
          <ArtifactThumbnail
            artifact={artifact}
            layout="list"
            posters={posters}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2">{title}</span>
            <ArtifactFacts item={item} now={now} />
          </div>
          <ArtifactDetails item={item} updating={updating} />
          <AudienceMark item={item} />
          {menu}
        </div>
      </Surface>
    );
  }

  return (
    <Surface
      variant="card"
      size="small"
      interactive
      replay="mask"
      role="group"
      aria-label={artifact.title}
      className="group relative flex w-full cursor-pointer flex-col"
      data-testid={testId}
      data-layout="grid"
    >
      {open}
      <div className="pointer-events-none relative z-10 flex flex-col gap-2 p-2">
        <ArtifactThumbnail
          artifact={artifact}
          layout="grid"
          posters={posters}
        />
        <div className="flex flex-col gap-1 px-1 pb-0.5">
          <span className="flex min-w-0 items-center gap-2">
            {title}
            <AudienceMark item={item} />
            {menu}
          </span>
          <ArtifactFacts item={item} now={now} />
          <ArtifactDetails item={item} updating={updating} />
        </div>
      </div>
    </Surface>
  );
}
