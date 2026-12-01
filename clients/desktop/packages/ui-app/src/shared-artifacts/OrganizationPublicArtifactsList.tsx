'use client';

import { useCallback, useMemo, useState, type JSX } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import { Button } from '@canopy/ui-shared/components';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { SharedArtifactListBody } from './SharedArtifactsList';
import { SharedArtifactTakedownDialog } from './SharedArtifactTakedownDialog';

/**
 * An organization's public artifacts, for its Owners and Admins (CAN-8017).
 * Mounted under the "Allow public artifacts" setting in the organization
 * Policies card (CAN-8018). A row the caller may take down offers it; the
 * list reloads after.
 */
export function OrganizationPublicArtifactsList({
  client,
  organizationId,
  onOpen,
}: {
  readonly client: SharedArtifactsClient | null;
  readonly organizationId: string;
  readonly onOpen: (artifactId: string) => void;
}): JSX.Element {
  const [generation, setGeneration] = useState(0);
  const [takingDown, setTakingDown] = useState<string | null>(null);
  const query = useMemo(
    () => ({ view: 'organizationPublic' as const, organizationId }),
    [organizationId],
  );
  const refresh = useCallback((): void => {
    setTakingDown(null);
    setGeneration((n) => n + 1);
  }, []);
  const rowAction = useCallback(
    (artifact: SharedArtifact): JSX.Element | null =>
      artifact.permissions.canTakedown && artifact.takedown === null ? (
        <Button
          type="button"
          variant="ghost-destructive"
          size="compact"
          onClick={(): void => setTakingDown(artifact.id)}
          data-testid={`organization-public-artifact-take-down-${artifact.id}`}
        >
          {SHARED_ARTIFACT_COPY.takedownAction}
        </Button>
      ) : null,
    [],
  );
  return (
    <div data-testid="organization-public-artifacts-list">
      <SharedArtifactListBody
        key={`${organizationId}:${generation}`}
        client={client}
        query={query}
        emptyLabel={SHARED_ARTIFACT_COPY.listEmptyOrganizationPublic}
        showOwner
        onOpen={onOpen}
        rowAction={rowAction}
      />
      {takingDown !== null && client !== null && (
        <SharedArtifactTakedownDialog
          client={client}
          artifactId={takingDown}
          mode="take_down"
          onDone={refresh}
          onReload={refresh}
          onCancel={(): void => setTakingDown(null)}
        />
      )}
    </div>
  );
}
