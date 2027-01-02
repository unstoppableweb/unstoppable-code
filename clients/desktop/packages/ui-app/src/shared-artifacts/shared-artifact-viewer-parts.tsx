'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import { Button, ErrorBanner } from '@canopy/ui-shared/components';
import { EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SharedArtifactTakedownDialog } from './SharedArtifactTakedownDialog';
import { SharedArtifactStatePanel } from './SharedArtifactStatePanel';
import {
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_TAKEDOWN_REASON_PHRASES,
} from './shared-artifact-copy';
import type { SharedArtifactsHost } from './shared-artifacts-host';

const COPY_STATUS_MS = 2_500;

export function UnavailablePanel(): JSX.Element {
  return (
    <SharedArtifactStatePanel
      testId="shared-artifact-unavailable"
      title={SHARED_ARTIFACT_COPY.unavailableTitle}
      body={SHARED_ARTIFACT_COPY.unavailableBody}
    />
  );
}

export function ViewerPage({
  bar,
  footer,
  children,
}: {
  readonly bar: ReactNode;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-testid="shared-artifact-page"
    >
      {bar}
      <main className="flex min-h-0 flex-1 flex-col">{children}</main>
      {footer}
    </div>
  );
}

export function UnsharedPanel(): JSX.Element {
  return (
    <SharedArtifactStatePanel
      testId="shared-artifact-unshared"
      title={SHARED_ARTIFACT_COPY.unsharedTitle}
      body={SHARED_ARTIFACT_COPY.unsharedBody}
    />
  );
}

export function SignInPanel({ href }: { readonly href: string }): JSX.Element {
  return (
    <SharedArtifactStatePanel
      testId="shared-artifact-sign-in"
      title={SHARED_ARTIFACT_COPY.signInTitle}
      body={SHARED_ARTIFACT_COPY.signInBody}
      action={
        <Button
          href={href}
          variant="primary"
          size="compact"
          data-testid="shared-artifact-sign-in-action"
        >
          {SHARED_ARTIFACT_COPY.signInAction}
        </Button>
      }
    />
  );
}

export function NoAccessPanel(): JSX.Element {
  return (
    <SharedArtifactStatePanel
      testId="shared-artifact-no-access"
      title={SHARED_ARTIFACT_COPY.noAccessTitle}
      body={SHARED_ARTIFACT_COPY.noAccessBody}
    />
  );
}

export function LoadErrorPanel({
  onRetry,
}: {
  readonly onRetry: () => void;
}): JSX.Element {
  return (
    <div
      className="mx-auto w-full max-w-md px-6 py-16"
      data-testid="shared-artifact-error"
    >
      <ErrorBanner
        className=""
        errorSource="shared-artifact-load"
        blockMessageFromReplay={false}
        error={SHARED_ARTIFACT_COPY.loadFailed}
        onRetry={onRetry}
      />
    </div>
  );
}

export function TakenDownArtifact({
  artifact,
  host,
  onArtifact,
  onReload,
}: {
  readonly artifact: AnySharedArtifact;
  readonly host: SharedArtifactsHost;
  readonly onArtifact: (artifact: AnySharedArtifact) => void;
  readonly onReload: () => void;
}): JSX.Element {
  const [restoring, setRestoring] = useState(false);
  const client = host.client;
  return (
    <>
      <SharedArtifactStatePanel
        testId="shared-artifact-taken-down"
        art={EyeOffIcon}
        title={SHARED_ARTIFACT_COPY.takenDownTitle}
        body={SHARED_ARTIFACT_COPY.takenDownBody(
          SHARED_ARTIFACT_TAKEDOWN_REASON_PHRASES[
            artifact.takedown?.reason ?? 'other'
          ],
        )}
        {...(client !== null && artifact.permissions.canTakedown
          ? {
              action: (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  onClick={(): void => setRestoring(true)}
                  data-testid="shared-artifact-restore"
                >
                  {SHARED_ARTIFACT_COPY.restoreAction}
                </Button>
              ),
            }
          : {})}
      />
      {restoring && client !== null && (
        <SharedArtifactTakedownDialog
          client={client}
          artifactId={artifact.id}
          mode="restore"
          live={artifact.kind === 'live'}
          onDone={(updated): void => {
            setRestoring(false);
            onArtifact(updated);
          }}
          onReload={(): void => {
            setRestoring(false);
            onReload();
          }}
          onCancel={(): void => setRestoring(false)}
        />
      )}
    </>
  );
}

export function useCopyStatus(): {
  readonly status: string | null;
  readonly show: (copied: boolean) => void;
} {
  const [status, setStatus] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => (): void => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  const show = useCallback((copied: boolean): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    setStatus(
      copied
        ? SHARED_ARTIFACT_COPY.linkCopied
        : SHARED_ARTIFACT_COPY.linkCopyFailed,
    );
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setStatus(null);
    }, COPY_STATUS_MS);
  }, []);
  return { status, show };
}
