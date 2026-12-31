'use client';

import type { JSX, ReactNode } from 'react';
import {
  EmptyState,
  Heading,
  Skeleton,
  Stack,
} from '@canopy/ui-shared/primitives';
import { CardStackIcon, type AppIcon } from '@canopy/ui-shared/icons/AppIcons';

/**
 * One full-page state of the shared artifact viewer: sign in, no access,
 * taken down, unshared or unavailable. Never names the owner. Each is an
 * `EmptyState` under the Artifacts glyph with at most one compact button as
 * its way forward (`docs/design/feedback.md`, Empty states).
 */
export function SharedArtifactStatePanel({
  title,
  body,
  action,
  art = CardStackIcon,
  testId,
}: {
  readonly title: string;
  readonly body: string;
  readonly action?: ReactNode;
  readonly art?: AppIcon;
  readonly testId: string;
}): JSX.Element {
  return (
    <div
      className="flex w-full flex-1 flex-col items-center justify-center px-6"
      role="status"
    >
      <EmptyState
        testId={testId}
        art={art}
        title={title}
        subtitle={body}
        {...(action === undefined ? {} : { action })}
      />
    </div>
  );
}

/** The skeleton of the chrome while the first read is in flight. */
export function SharedArtifactLoadingPanel({
  label,
}: {
  readonly label: string;
}): JSX.Element {
  return (
    <div className="w-full px-6 py-6">
      <Skeleton loading label={label} testId="shared-artifact-loading">
        <Stack gap="item">
          <Heading level={1} variant="section">
            Shared artifact title
          </Heading>
          <p className="text-s fg-secondary">Last updated on a recent date</p>
          <div className="h-80 w-full" />
        </Stack>
      </Skeleton>
    </div>
  );
}
