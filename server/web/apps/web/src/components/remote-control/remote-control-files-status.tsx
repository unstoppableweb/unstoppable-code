'use client';
import { useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  EmptyStateRow,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import { CloudSandboxStatusLine } from '@canopy/ui-app/cloud-sandbox-status';
import type { RemoteControlFileTree } from './use-remote-control-file-tree';

export interface RemoteControlFilesStatus {
  readonly statusBar: ReactNode | undefined;
  readonly notice: ReactNode | undefined;
  readonly emptyState: ReactNode | undefined;
}
export const SAVED_COPY_EXPLANATION =
  'Saved copy from a completed turn; may differ from current working files';

export function renderRemoteControlFilesStatus(
  tree: RemoteControlFileTree,
): RemoteControlFilesStatus {
  const kind = tree.sandbox.kind;
  if (
    kind === 'no-sandbox' &&
    !tree.savedCopiesLoading &&
    !tree.savedCopiesError &&
    !tree.hasSavedCopies
  )
    return {
      statusBar: undefined,
      notice: undefined,
      emptyState: (
        <span data-testid="remote-control-files-no-sandbox">
          Files appear after the first turn.
        </span>
      ),
    };
  const offline = kind !== 'ready';
  const nestedSaved =
    tree.relativeDir === 'deliverables' ||
    tree.relativeDir.startsWith('deliverables/');
  const statusBar = offline ? (
    <RemoteControlFilesStatusLine key={tree.fileRootLocalId} tree={tree} />
  ) : undefined;
  const notice = tree.rootsStale ? (
    <div className="px-2 py-1">
      <ErrorBanner
        className=""
        errorSource="portal-files-roots-refresh"
        error="Couldn’t refresh the folder list. It may be out of date."
        testId="remote-control-files-roots-stale"
        onRetry={tree.onRetryRoots}
        retrying={tree.rootsPending}
      />
    </div>
  ) : undefined;
  let emptyState: ReactNode | undefined;
  if (
    offline &&
    (tree.savedCopiesError ||
      (tree.savedCopiesLoading && (tree.relativeDir === '' || nestedSaved)))
  ) {
    emptyState = (
      <RemoteControlSavedFilesRecovery key={tree.fileRootLocalId} tree={tree} />
    );
  } else if (offline && tree.relativeDir !== '' && !nestedSaved) {
    emptyState = (
      <div className="flex flex-col items-center gap-2">
        <span>Working files are unavailable while the project is offline.</span>
        <Button
          size="compact"
          data-testid="remote-control-files-view-saved"
          onClick={() => tree.onListDirectory('deliverables')}
        >
          View saved files
        </Button>
      </div>
    );
  } else if (offline && tree.savedCopiesLoading) {
    emptyState = undefined;
  } else if (offline && !tree.hasSavedCopies) {
    emptyState = <EmptyStateRow title="No saved files yet." />;
  } else if (tree.rootsError) {
    emptyState = (
      <div className="flex flex-col items-center gap-2">
        <span>Couldn’t load files.</span>
        <Button
          size="compact"
          data-testid="remote-control-files-retry-roots"
          onClick={tree.onRetryRoots}
        >
          Try again
        </Button>
      </div>
    );
  } else if (tree.directoryUnavailable) {
    emptyState = (
      <div className="flex flex-col items-center gap-2">
        <span>This directory is no longer available.</span>
        <Button
          size="compact"
          data-testid="remote-control-files-back-to-workspace"
          onClick={() => tree.onListDirectory('')}
        >
          Back to project
        </Button>
      </div>
    );
  } else if (tree.directoryError) {
    emptyState = (
      <div className="flex flex-col items-center gap-2">
        <span>Couldn’t load this directory.</span>
        <Button
          size="compact"
          data-testid="remote-control-files-retry"
          disabled={tree.retryPending}
          onClick={tree.onRetry}
        >
          {tree.retryPending ? 'Trying again…' : 'Try again'}
        </Button>
      </div>
    );
  }
  return { statusBar, notice, emptyState };
}

function RemoteControlFilesStatusLine({
  tree,
}: {
  readonly tree: RemoteControlFileTree;
}): JSX.Element | null {
  const kind = tree.sandbox.kind;
  if (kind === 'ready') return null;
  const nestedSaved =
    tree.relativeDir === 'deliverables' ||
    tree.relativeDir.startsWith('deliverables/');
  return (
    <CloudSandboxStatusLine
      kind={kind}
      pending={tree.wakePending}
      {...(tree.wakeAllowed && { onWake: tree.onWake })}
      onTryAgain={tree.onWake}
      testIdPrefix="remote-control-files"
    >
      {nestedSaved && (
        <span
          title={SAVED_COPY_EXPLANATION}
          data-testid="remote-control-files-saved-copy"
        >
          Saved copy
          <span className="sr-only"> — {SAVED_COPY_EXPLANATION}</span>
        </span>
      )}
    </CloudSandboxStatusLine>
  );
}

function RemoteControlSavedFilesRecovery({
  tree,
}: {
  readonly tree: RemoteControlFileTree;
}): JSX.Element {
  const [requested, setRequested] = useState(false);
  if (tree.savedCopiesLoading && !requested) return <></>;
  const pending = tree.retryPending || tree.savedCopiesLoading;
  return (
    <div className="flex flex-col items-center gap-2">
      <span>
        {tree.savedCopiesLoading
          ? 'Loading saved files…'
          : 'Couldn’t load saved files.'}
      </span>
      <Button
        size="compact"
        data-testid="remote-control-files-retry-saved"
        aria-disabled={pending}
        onClick={() => {
          if (pending) return;
          setRequested(true);
          tree.onRetrySavedFiles();
        }}
      >
        Try again
      </Button>
    </div>
  );
}
