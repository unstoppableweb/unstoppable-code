'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  SharedArtifactsClientError,
  type LiveArtifactServing,
  type LiveArtifactsClient,
} from '@canopy/app-core';
import type {
  AnySharedArtifact,
  LiveArtifact,
} from '@canopy/protocol/canopy-core';
import type { LiveArtifactSource } from '@canopy/protocol/shared-artifacts';
import {
  Button,
  ConfirmDialog,
  Heading,
  LoadingSpinner,
  Notice,
  Popover,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useResourceContext } from '../capability/ResourceContext';
import {
  liveArtifactAppState,
  liveArtifactLocalStatus,
  liveArtifactShareContext,
  publishLiveArtifactChange,
  readLiveArtifactPortState,
  type LiveArtifactAppState,
  type LiveArtifactLocalStatus,
} from './live-artifact-share-state';
import {
  LIVE_ARTIFACT_COPY,
  SHARED_ARTIFACT_COPY,
} from './shared-artifact-copy';
import { sharedArtifactPublishFailureCopy } from './shared-artifact-failure-copy';
import { newSharedArtifactIdempotencyKey } from './shared-artifact-view-model';
import type { SharedArtifactsHost } from './shared-artifacts-host';
import { SharedArtifactShareDialog } from './SharedArtifactShareDialog';

type Phase =
  | { readonly type: 'loading' }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'ready'; readonly artifact: LiveArtifact | null };

const LIVE_REFRESH_FAST_MS = 2_000;
const LIVE_REFRESH_FAST_WINDOW_MS = 30_000;
const LIVE_REFRESH_SLOW_MS = 10_000;
const LIVE_LOCAL_REFRESH_MS = 2_000;

function withinRefresh<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LIVE_REFRESH_SLOW_MS);
  });
  return Promise.race([read.catch(() => null), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function sameLocalStatus(
  a: LiveArtifactLocalStatus | null,
  b: LiveArtifactLocalStatus | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.connected === b.connected &&
    a.port === b.port &&
    a.offlineReason === b.offlineReason &&
    a.lastConnectedAt === b.lastConnectedAt
  );
}

function useLiveArtifactRefresh({
  live,
  source,
  artifactId,
  fastUntilRef,
  versionRef,
  changingRef,
  onArtifact,
}: {
  readonly live: LiveArtifactsClient | undefined;
  readonly source: LiveArtifactSource;
  readonly artifactId: string | null;
  readonly fastUntilRef: RefObject<number>;
  readonly versionRef: RefObject<number>;
  readonly changingRef: RefObject<boolean>;
  readonly onArtifact: (artifact: LiveArtifact) => void;
}): LiveArtifactLocalStatus | null {
  const [local, setLocal] = useState<{
    readonly artifactId: string;
    readonly status: LiveArtifactLocalStatus | null;
  } | null>(null);
  const onArtifactRef = useRef(onArtifact);
  onArtifactRef.current = onArtifact;
  const { workspace } = source;

  useEffect(() => {
    if (artifactId === null || live === undefined) return undefined;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastRead = Date.now();
    let getPending = false;
    let servedPending = false;
    const readArtifact = (): Promise<AnySharedArtifact | null> => {
      getPending = true;
      const read = live.get(artifactId);
      read.then(
        () => {
          getPending = false;
        },
        () => {
          getPending = false;
        },
      );
      return withinRefresh(read);
    };
    const readServed = (): Promise<readonly LiveArtifactServing[] | null> => {
      const read = servedPending ? undefined : live.servedIn?.(workspace);
      if (read === undefined) return Promise.resolve(null);
      servedPending = true;
      read.then(
        () => {
          servedPending = false;
        },
        () => {
          servedPending = false;
        },
      );
      return withinRefresh(read);
    };
    const tick = async (): Promise<void> => {
      const now = Date.now();
      const readServer =
        !getPending &&
        (now < fastUntilRef.current
          ? now - lastRead >= LIVE_REFRESH_FAST_MS
          : now - lastRead >= LIVE_REFRESH_SLOW_MS);
      const version = versionRef.current;
      const freshRead = readServer ? readArtifact() : Promise.resolve(null);
      const served = await readServed();
      if (!active) return;
      if (served !== null) {
        const next = liveArtifactLocalStatus(served, artifactId);
        setLocal((current) =>
          current !== null &&
          current.artifactId === artifactId &&
          sameLocalStatus(current.status, next)
            ? current
            : { artifactId, status: next },
        );
      }
      const fresh = await freshRead;
      if (!active) return;
      if (readServer) lastRead = Date.now();
      if (
        fresh !== null &&
        fresh.kind === 'live' &&
        !changingRef.current &&
        version === versionRef.current
      )
        onArtifactRef.current(fresh);
    };
    const run = (): void => {
      timer = null;
      void tick()
        .catch(() => undefined)
        .finally(() => {
          if (active) timer = setTimeout(run, LIVE_LOCAL_REFRESH_MS);
        });
    };
    run();
    return (): void => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [artifactId, changingRef, fastUntilRef, live, versionRef, workspace]);

  return artifactId !== null && local?.artifactId === artifactId
    ? local.status
    : null;
}

function LiveArtifactSharePopoverState({
  title,
  anchorRef,
  ownerDocument,
  onClose,
  testId,
  children,
}: {
  readonly title: string;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
  readonly onClose: () => void;
  readonly testId: string;
  readonly children: ReactNode;
}): JSX.Element {
  const titleId = useId();
  return (
    <Popover
      open
      onOpenChange={(open): void => {
        if (!open) onClose();
      }}
      anchorRef={anchorRef}
      placement="bottom-right"
      width="content"
      aria-labelledby={titleId}
      data-testid={testId}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
    >
      <div className="flex w-96 max-w-full flex-col gap-4">
        <Heading level={2} variant="section" truncate id={titleId}>
          <span className={REPLAY_MASK_CLASS}>{title}</span>
        </Heading>
        {children}
      </div>
    </Popover>
  );
}

export function LiveArtifactSourceShareDialog({
  host,
  source,
  title,
  moveArtifactId,
  onClose,
  onOpened,
  anchorRef,
  ownerDocument,
}: {
  readonly host: SharedArtifactsHost;
  readonly source: LiveArtifactSource;
  readonly title: string;
  readonly moveArtifactId?: string;
  readonly onClose: () => void;
  readonly onOpened?: () => void;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
}): JSX.Element {
  const client = host.client;
  const live = client?.live;
  const shareHost = host.share;
  const shareContext = liveArtifactShareContext(useResourceContext());
  const usable =
    host.capabilities.live === true &&
    client !== null &&
    shareHost !== undefined &&
    live?.share !== undefined &&
    live.servedIn !== undefined;
  const [phase, setPhase] = useState<Phase>(
    usable
      ? { type: 'loading' }
      : { type: 'failed', message: SHARED_ARTIFACT_COPY.sharingUnavailable },
  );
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const moveKeyRef = useRef<string | null>(null);
  const movedRef = useRef(false);
  const openedRef = useRef(false);
  const fastUntilRef = useRef(0);
  const versionRef = useRef(0);
  const changingRef = useRef(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    if (!usable || live === undefined) return undefined;
    let active = true;
    setPhase({ type: 'loading' });
    const lookup = async (): Promise<LiveArtifact | null> => {
      if (moveArtifactId !== undefined && movedRef.current) {
        const moved = await live.get(moveArtifactId);
        return moved.kind === 'live' ? moved : null;
      }
      if (moveArtifactId !== undefined) {
        if (live.share === undefined)
          throw new SharedArtifactsClientError({
            kind: 'capability_unavailable',
          });
        moveKeyRef.current ??= newSharedArtifactIdempotencyKey();
        const moved = await live.share({
          source,
          title,
          artifactId: moveArtifactId,
          idempotencyKey: moveKeyRef.current,
        });
        moveKeyRef.current = null;
        movedRef.current = true;
        fastUntilRef.current = Date.now() + LIVE_REFRESH_FAST_WINDOW_MS;
        publishLiveArtifactChange();
        host.share?.notify({
          tone: 'success',
          message: LIVE_ARTIFACT_COPY.moved,
        });
        return moved;
      }
      return (
        await readLiveArtifactPortState(live, source.workspace, source.port)
      ).artifact;
    };
    lookup().then(
      (artifact) => {
        if (active) setPhase({ type: 'ready', artifact });
      },
      (error: unknown) => {
        if (!active) return;
        setPhase({
          type: 'failed',
          message: sharedArtifactPublishFailureCopy(
            error,
            moveArtifactId === undefined
              ? SHARED_ARTIFACT_COPY.lookupFailed
              : LIVE_ARTIFACT_COPY.shareFailed,
            'live',
          ),
        });
      },
    );
    return (): void => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, usable]);

  useEffect(() => {
    if (phase.type !== 'ready' || openedRef.current) return;
    openedRef.current = true;
    onOpened?.();
  }, [onOpened, phase.type]);

  const onArtifact = useCallback((artifact: AnySharedArtifact): void => {
    setNotice(null);
    versionRef.current += 1;
    publishLiveArtifactChange();
    if (artifact.kind !== 'live') return;
    const current = phaseRef.current;
    if (current.type === 'ready' && current.artifact === null)
      fastUntilRef.current = Date.now() + LIVE_REFRESH_FAST_WINDOW_MS;
    setPhase({ type: 'ready', artifact });
  }, []);
  const onChanging = useCallback((changing: boolean): void => {
    changingRef.current = changing;
    versionRef.current += 1;
  }, []);
  const onRefreshed = useCallback((artifact: LiveArtifact): void => {
    setPhase((current) =>
      current.type === 'ready' &&
      current.artifact !== null &&
      current.artifact.id === artifact.id &&
      JSON.stringify(current.artifact) !== JSON.stringify(artifact)
        ? { type: 'ready', artifact }
        : current,
    );
  }, []);
  const reload = useCallback((next?: string): void => {
    setNotice(next ?? null);
    setAttempt((n) => n + 1);
  }, []);

  const readyArtifact = phase.type === 'ready' ? phase.artifact : null;
  const local = useLiveArtifactRefresh({
    live,
    source,
    artifactId: readyArtifact?.id ?? null,
    fastUntilRef,
    versionRef,
    changingRef,
    onArtifact: onRefreshed,
  });

  const appState =
    readyArtifact === null ? null : liveArtifactAppState(readyArtifact, local);
  const appStateRef = useRef<LiveArtifactAppState | null>(null);
  useEffect(() => {
    if (appState === null) return;
    if (appStateRef.current !== null && appStateRef.current !== appState)
      publishLiveArtifactChange();
    appStateRef.current = appState;
  }, [appState]);

  if (phase.type === 'loading')
    return anchorRef === undefined ? (
      <ConfirmDialog
        title={title}
        message={
          moveArtifactId === undefined
            ? LIVE_ARTIFACT_COPY.panelChecking
            : LIVE_ARTIFACT_COPY.panelMoving
        }
        confirmLabel={SHARED_ARTIFACT_COPY.lookupRetry}
        busyLabel={SHARED_ARTIFACT_COPY.lookupRetry}
        busy
        onConfirm={(): void => undefined}
        onCancel={onClose}
        dataTestId="shared-artifact-lookup-loading"
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      />
    ) : (
      <LiveArtifactSharePopoverState
        title={title}
        anchorRef={anchorRef}
        onClose={onClose}
        testId="shared-artifact-lookup-loading"
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      >
        <div className="flex items-center gap-3" role="status">
          <LoadingSpinner sizePx={14} decorative />
          <p className="text-s fg-secondary">
            {moveArtifactId === undefined
              ? LIVE_ARTIFACT_COPY.panelChecking
              : LIVE_ARTIFACT_COPY.panelMoving}
          </p>
        </div>
      </LiveArtifactSharePopoverState>
    );
  if (phase.type === 'failed' || client === null || shareHost === undefined) {
    const message =
      phase.type === 'failed'
        ? phase.message
        : SHARED_ARTIFACT_COPY.sharingUnavailable;
    return anchorRef === undefined ? (
      <ConfirmDialog
        title={title}
        message={message}
        confirmLabel={SHARED_ARTIFACT_COPY.lookupRetry}
        confirmDisabled={!usable}
        onConfirm={(): void => reload()}
        onCancel={onClose}
        dataTestId="shared-artifact-lookup-failed"
        confirmTestId="shared-artifact-lookup-retry"
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      />
    ) : (
      <LiveArtifactSharePopoverState
        title={title}
        anchorRef={anchorRef}
        onClose={onClose}
        testId="shared-artifact-lookup-failed"
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      >
        <Notice
          intent="destructive"
          errorSource="live-artifact-share-lookup"
          actions={
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={!usable}
              data-testid="shared-artifact-lookup-retry"
              onClick={(): void => reload()}
            >
              {SHARED_ARTIFACT_COPY.lookupRetry}
            </Button>
          }
        >
          {message}
        </Notice>
      </LiveArtifactSharePopoverState>
    );
  }
  return (
    <SharedArtifactShareDialog
      subject={
        phase.artifact === null
          ? { artifact: null, liveDraft: { source, title } }
          : { artifact: phase.artifact }
      }
      client={client}
      share={shareHost}
      absoluteUrl={host.absoluteUrl}
      copyText={host.copyText}
      onArtifact={onArtifact}
      onChanging={onChanging}
      onReload={reload}
      notice={notice}
      publicLinkOrganizationId={shareContext.publicLinkOrganizationId}
      {...(shareContext.context === undefined
        ? {}
        : { workContext: shareContext.context })}
      liveStatus={local}
      onUnshared={publishLiveArtifactChange}
      onClose={onClose}
      viewer={host.viewer}
      openArtifact={host.openArtifact}
      {...(anchorRef === undefined ? {} : { anchorRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
    />
  );
}
