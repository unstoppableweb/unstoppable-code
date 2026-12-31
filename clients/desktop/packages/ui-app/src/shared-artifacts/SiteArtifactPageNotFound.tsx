'use client';

import type { JSX } from 'react';
import { Button, Stack } from '@canopy/ui-shared/components';
import { Heading } from '@canopy/ui-shared/primitives';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';

/**
 * A page address a site artifact doesn't have, or any page address on an
 * artifact that isn't a site (CAN-8079). It sits in the content area, so the
 * chrome stays, and renders only once the viewer has access.
 */
export function SiteArtifactPageNotFound({
  onOpenEntry,
}: {
  readonly onOpenEntry: () => void;
}): JSX.Element {
  return (
    <div
      className="mx-auto flex w-full max-w-md flex-col justify-center px-6 py-16"
      data-testid="shared-artifact-page-not-found"
      role="status"
    >
      <Stack gap="item">
        <Heading level={2} variant="section">
          {SHARED_ARTIFACT_COPY.sitePageNotFoundTitle}
        </Heading>
        <p className="text-s fg-secondary">
          {SHARED_ARTIFACT_COPY.sitePageNotFoundBody}
        </p>
        <div>
          <Button
            type="button"
            variant="link"
            onClick={onOpenEntry}
            data-testid="shared-artifact-page-not-found-entry"
          >
            {SHARED_ARTIFACT_COPY.sitePageNotFoundAction}
          </Button>
        </div>
      </Stack>
    </div>
  );
}
