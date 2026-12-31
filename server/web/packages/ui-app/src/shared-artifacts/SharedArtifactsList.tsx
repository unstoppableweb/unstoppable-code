'use client';

import type { JSX, ReactNode } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import {
  useAnySharedArtifactList,
  type SharedArtifactListQuery,
} from '@canopy/app-state/shared-artifacts';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import {
  Button,
  ErrorBanner,
  Skeleton,
  Stack,
} from '@canopy/ui-shared/components';
import { Badge, ListRow } from '@canopy/ui-shared/primitives';
import { LiveArtifactMark } from './LiveArtifactMark';
import {
  LIVE_ARTIFACT_COPY,
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_KIND_LABELS,
} from './shared-artifact-copy';
import { SharedArtifactListEmpty } from './shared-artifact-list-empty';
import {
  formatSharedArtifactTime,
  isSharedArtifactEffectivelyPublic,
  isSharedArtifactPublicLinkPaused,
} from './shared-artifact-view-model';

function SharedArtifactRow({
  artifact,
  showOwner,
  onOpen,
}: {
  readonly artifact: AnySharedArtifact;
  readonly showOwner: boolean;
  readonly onOpen: (artifactId: string) => void;
}): JSX.Element {
  const facts = [
    artifact.kind === 'live'
      ? LIVE_ARTIFACT_COPY.kindLabel
      : SHARED_ARTIFACT_KIND_LABELS[artifact.kind],
    ...(showOwner && artifact.owner.name ? [artifact.owner.name] : []),
    formatSharedArtifactTime(artifact.updatedAt),
  ].filter((fact) => fact !== '');
  const badge = isSharedArtifactEffectivelyPublic(artifact) ? (
    <Badge tone="info" size="compact">
      {SHARED_ARTIFACT_COPY.badgePublic}
    </Badge>
  ) : isSharedArtifactPublicLinkPaused(artifact) ? (
    <Badge tone="warning" size="compact">
      {SHARED_ARTIFACT_COPY.badgePaused}
    </Badge>
  ) : undefined;
  const live =
    artifact.kind === 'live' ? (
      <LiveArtifactMark connected={artifact.live.connected} />
    ) : undefined;
  const trailing =
    live !== undefined && badge !== undefined ? (
      <span className="flex items-center gap-1.5">
        {live}
        {badge}
      </span>
    ) : (
      (live ?? badge)
    );
  return (
    <ListRow
      type="button"
      description={facts.join(' · ')}
      {...(trailing === undefined ? {} : { trailing })}
      onClick={(): void => onOpen(artifact.id)}
      data-testid={`shared-artifact-row-${artifact.id}`}
    >
      {artifact.title}
    </ListRow>
  );
}

export function SharedArtifactListBody({
  client,
  query,
  emptyLabel,
  showOwner,
  onOpen,
  rowAction,
}: {
  readonly client: SharedArtifactsClient | null;
  readonly query: SharedArtifactListQuery;
  readonly emptyLabel: string;
  readonly showOwner: boolean;
  readonly onOpen: (artifactId: string) => void;
  readonly rowAction?: (artifact: AnySharedArtifact) => ReactNode;
}): JSX.Element | null {
  const { state, loadMore, retry } = useAnySharedArtifactList(client, query);
  if (state.status === 'unavailable') return null;
  if (state.status === 'loading')
    return (
      <Skeleton
        loading
        label="Loading artifacts"
        testId="shared-artifact-list-loading"
        className="w-full"
      >
        <SharedArtifactListEmpty label={emptyLabel} />
      </Skeleton>
    );
  if (state.status === 'failed')
    return (
      <ErrorBanner
        className=""
        errorSource="shared-artifact-list"
        blockMessageFromReplay={false}
        error={SHARED_ARTIFACT_COPY.listFailed}
        onRetry={retry}
        testId="shared-artifact-list-error"
      />
    );
  if (state.artifacts.length === 0)
    return <SharedArtifactListEmpty label={emptyLabel} />;
  return (
    <Stack gap="item">
      <Stack gap="tight" data-testid="shared-artifact-list-rows">
        {state.artifacts.map((artifact) => {
          const row = (
            <SharedArtifactRow
              key={artifact.id}
              artifact={artifact}
              showOwner={showOwner}
              onOpen={onOpen}
            />
          );
          const action = rowAction?.(artifact);
          if (action === undefined || action === null || action === false)
            return row;
          return (
            <div key={artifact.id} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">{row}</div>
              {action}
            </div>
          );
        })}
      </Stack>
      {state.loadMoreFailure !== null && (
        <ErrorBanner
          className=""
          errorSource="shared-artifact-list-more"
          blockMessageFromReplay={false}
          error={SHARED_ARTIFACT_COPY.listLoadMoreFailed}
        />
      )}
      {state.nextCursor !== null && (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          className="self-start"
          loading={state.loadingMore}
          onClick={loadMore}
          data-testid="shared-artifact-list-load-more"
        >
          {SHARED_ARTIFACT_COPY.listLoadMore}
        </Button>
      )}
    </Stack>
  );
}
