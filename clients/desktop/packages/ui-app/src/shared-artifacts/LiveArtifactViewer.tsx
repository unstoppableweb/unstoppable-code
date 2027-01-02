'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  isSharedArtifactsClientError,
  type LiveArtifactHandoff,
} from '@canopy/app-core';
import type {
  AnySharedArtifact,
  LiveArtifact,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_ARTIFACT_HANDOFF_PATH,
  sharedArtifactSharePath,
} from '@canopy/protocol/shared-artifacts';
import {
  Button,
  LoadingSpinner,
  ShareActionButton,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  AlertTriangle,
  EyeOffIcon,
  LinkIcon,
  Pencil,
} from '@canopy/ui-shared/icons/AppIcons';
import { useSharedArtifactShareState } from './shared-artifact-people-presence';
import {
  LIVE_ARTIFACT_COPY,
  SHARED_ARTIFACT_COPY,
} from './shared-artifact-copy';
import { SharedArtifactRenameDialog } from './SharedArtifactRenameDialog';
import { SharedArtifactReportDialog } from './SharedArtifactReportDialog';
import { SharedArtifactShareDialog } from './SharedArtifactShareDialog';
import { SharedArtifactStatePanel } from './SharedArtifactStatePanel';
import { SharedArtifactTakedownDialog } from './SharedArtifactTakedownDialog';
import {
  SharedArtifactViewerBar,
  SharedArtifactViewerByline,
  SharedArtifactViewerFooter,
  SharedArtifactViewerMoreMenu,
  SharedArtifactViewerTitle,
  sharedArtifactByline,
} from './SharedArtifactViewerHeader';
import {
  canRenameSharedArtifact,
  canReportSharedArtifact,
  isOutsideSharedArtifactAudience,
} from './shared-artifact-view-model';
import {
  LoadErrorPanel,
  NoAccessPanel,
  SignInPanel,
  TakenDownArtifact,
  UnsharedPanel,
  ViewerPage,
  useCopyStatus,
} from './shared-artifact-viewer-parts';
import type {
  SharedArtifactSitePageHost,
  SharedArtifactsHost,
} from './shared-artifacts-host';

type LiveLoad =
  | { readonly status: 'ready'; readonly artifact: LiveArtifact }
  | { readonly status: 'loading' }
  | { readonly status: 'signIn' }
  | { readonly status: 'noAccess' }
  | { readonly status: 'unshared' }
  | { readonly status: 'error' };

type Opening = 'idle' | 'opening' | 'failed' | 'returned';

const HANDOFF_REPEAT_MS = 30_000;

const HANDOFF_STUCK_MS = 30_000;

const WAITING_STUCK_MS = 30_000;

function handoffKey(artifactId: string): string {
  return `live-artifact-handoff:${artifactId.toLowerCase()}`;
}

function recentHandoff(artifactId: string, now: number): boolean {
  try {
    const at = Number(window.sessionStorage.getItem(handoffKey(artifactId)));
    return Number.isFinite(at) && at > 0 && now - at < HANDOFF_REPEAT_MS;
  } catch {
    return false;
  }
}

function rememberHandoff(artifactId: string, now: number): void {
  try {
    window.sessionStorage.setItem(handoffKey(artifactId), String(now));
  } catch {}
}

export function liveArtifactHandoffAction(
  artifactId: string,
  handoff: Pick<LiveArtifactHandoff, 'origin'>,
): string | null {
  let url: URL;
  try {
    url = new URL(LIVE_ARTIFACT_HANDOFF_PATH, handoff.origin);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== handoff.origin ||
    !url.hostname.startsWith(`${artifactId.toLowerCase()}.`)
  )
    return null;
  return url.href;
}

function whenShown(run: () => void): () => void {
  if ('prerendering' in document && document.prerendering === true) {
    const onActivate = (): void => run();
    document.addEventListener('prerenderingchange', onActivate, {
      once: true,
    });
    return (): void =>
      document.removeEventListener('prerenderingchange', onActivate);
  }
  run();
  return (): void => undefined;
}

function LiveArtifactWaitingPage({
  label,
  children,
  connected,
}: {
  readonly label: string;
  readonly children?: ReactNode;
  readonly connected?: boolean;
}): JSX.Element {
  return (
    <div
      className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center"
      data-testid="live-artifact-viewer"
      data-live-state="waiting"
      {...(connected === undefined
        ? {}
        : { 'data-live-connected': connected ? 'true' : 'false' })}
    >
      <div
        role="status"
        aria-live="polite"
        className="flex items-center justify-center fg-tertiary"
        data-testid="live-artifact-waiting"
      >
        <LoadingSpinner sizePx={24} decorative />
        <span className="sr-only">{label}</span>
      </div>
      {children}
    </div>
  );
}

function offline(artifact: LiveArtifact): LiveArtifact {
  return { ...artifact, live: { ...artifact.live, connected: false } };
}

function useLiveArtifact(
  host: SharedArtifactsHost,
  artifactId: string,
  initial: LiveArtifact,
): {
  readonly load: LiveLoad;
  readonly setLoad: (load: LiveLoad) => void;
  readonly reload: () => void;
} {
  const live = host.capabilities.view ? (host.client?.live ?? null) : null;
  const [load, setLoad] = useState<LiveLoad>({
    status: 'ready',
    artifact: initial,
  });
  const generation = useRef(0);
  const stuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { signedIn } = host.viewer;
  const reload = useCallback((): void => {
    generation.current += 1;
    const current = generation.current;
    if (live === null) {
      setLoad({ status: 'error' });
      return;
    }
    setLoad({ status: 'loading' });
    if (stuckTimer.current !== null) clearTimeout(stuckTimer.current);
    const stuck = setTimeout(() => {
      stuckTimer.current = null;
      if (current !== generation.current) return;
      generation.current += 1;
      setLoad({ status: 'error' });
    }, WAITING_STUCK_MS);
    stuckTimer.current = stuck;
    live.get(artifactId).then(
      (artifact: AnySharedArtifact) => {
        clearTimeout(stuck);
        if (current !== generation.current) return;
        setLoad(
          artifact.kind === 'live'
            ? { status: 'ready', artifact }
            : { status: 'error' },
        );
      },
      (error: unknown) => {
        clearTimeout(stuck);
        if (current !== generation.current) return;
        const kind = isSharedArtifactsClientError(error) ? error.kind : null;
        if (kind === 'unauthenticated') setLoad({ status: 'signIn' });
        else if (kind === 'not_found')
          setLoad({ status: signedIn ? 'noAccess' : 'signIn' });
        else setLoad({ status: 'error' });
      },
    );
  }, [artifactId, live, signedIn]);
  useEffect(
    () => (): void => {
      generation.current += 1;
      if (stuckTimer.current !== null) clearTimeout(stuckTimer.current);
      stuckTimer.current = null;
    },
    [],
  );
  return { load, setLoad, reload };
}

export function LiveArtifactViewer({
  artifactId,
  initial,
  host,
}: {
  readonly artifactId: string;
  readonly initial: LiveArtifact;
  readonly host: SharedArtifactsHost;
}): JSX.Element {
  const { load, setLoad, reload } = useLiveArtifact(host, artifactId, initial);
  const bar = (
    <SharedArtifactViewerBar chrome={host.chrome} viewer={host.viewer} />
  );
  const statePage = (panel: ReactNode): JSX.Element => (
    <ViewerPage bar={bar}>{panel}</ViewerPage>
  );
  switch (load.status) {
    case 'loading':
      return <LiveArtifactWaitingPage label={SHARED_ARTIFACT_COPY.loading} />;
    case 'signIn':
      return statePage(
        <SignInPanel
          href={host.signInHref(sharedArtifactSharePath(artifactId))}
        />,
      );
    case 'noAccess':
      return statePage(<NoAccessPanel />);
    case 'unshared':
      return statePage(<UnsharedPanel />);
    case 'error':
      return statePage(<LoadErrorPanel onRetry={reload} />);
    case 'ready':
      break;
  }
  const { artifact } = load;
  if (artifact.takedown !== null)
    return statePage(
      <TakenDownArtifact
        artifact={artifact}
        host={host}
        onArtifact={(updated): void => {
          if (updated.kind === 'live')
            setLoad({ status: 'ready', artifact: updated });
          else reload();
        }}
        onReload={reload}
      />,
    );
  return (
    <ReadyLiveArtifact
      artifact={artifact}
      host={host}
      onArtifact={(updated): void =>
        setLoad({ status: 'ready', artifact: updated })
      }
      onLoad={setLoad}
      onReload={reload}
    />
  );
}

const NO_PAGES: SharedArtifactSitePageHost = {
  path: null,
  fragment: null,
  navigate: (): void => undefined,
};

function ReadyLiveArtifact({
  artifact,
  host,
  onArtifact,
  onLoad,
  onReload,
}: {
  readonly artifact: LiveArtifact;
  readonly host: SharedArtifactsHost;
  readonly onArtifact: (artifact: LiveArtifact) => void;
  readonly onLoad: (load: LiveLoad) => void;
  readonly onReload: () => void;
}): JSX.Element {
  const client = host.client;
  const live = host.capabilities.view ? (client?.live ?? null) : null;
  const [opening, setOpening] = useState<Opening>('idle');
  const [handoff, setHandoff] = useState<{
    readonly action: string;
    readonly code: string;
  } | null>(null);
  const [sharing, setSharing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [takingDown, setTakingDown] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const shareState = useSharedArtifactShareState(
    artifact,
    client?.people ?? null,
  );
  const copy = useCopyStatus();
  const { viewer } = host;
  const { signedIn } = viewer;
  const artifactId = artifact.id;
  const connected = artifact.live.connected;

  const setDocumentTitle = host.chrome?.setDocumentTitle;
  useEffect(() => {
    if (setDocumentTitle === undefined) return undefined;
    setDocumentTitle(artifact.title);
    return (): void => setDocumentTitle(null);
  }, [artifact.title, setDocumentTitle]);

  const latest = useRef({ artifact, onArtifact, onLoad, onReload, signedIn });
  latest.current = { artifact, onArtifact, onLoad, onReload, signedIn };
  const requesting = useRef(false);
  const request = useRef(0);
  const open = useCallback((): void => {
    if (requesting.current) return;
    if (live?.viewerCode === undefined) {
      setOpening('failed');
      return;
    }
    requesting.current = true;
    request.current += 1;
    const current = request.current;
    setOpening('opening');
    live.viewerCode(artifactId).then(
      (answer) => {
        if (current !== request.current) return;
        requesting.current = false;
        const action = liveArtifactHandoffAction(artifactId, answer);
        if (action === null) {
          setOpening('failed');
          return;
        }
        rememberHandoff(artifactId, Date.now());
        setHandoff({ action, code: answer.code });
      },
      (error: unknown) => {
        if (current !== request.current) return;
        requesting.current = false;
        const props = latest.current;
        if (!isSharedArtifactsClientError(error)) {
          setOpening('failed');
          return;
        }
        if (error.live === 'notConnected') {
          setOpening('idle');
          props.onArtifact(offline(props.artifact));
        } else if (error.kind === 'unauthenticated')
          props.onLoad({ status: 'signIn' });
        else if (error.kind === 'not_found')
          props.onLoad({ status: props.signedIn ? 'noAccess' : 'signIn' });
        else if (error.code === 'core.sharedArtifact.takenDown')
          props.onReload();
        else setOpening('failed');
      },
    );
  }, [artifactId, live]);

  const waitingForCode = opening === 'opening' && handoff === null;
  useEffect(() => {
    if (!waitingForCode) return undefined;
    const timer = setTimeout(() => {
      request.current += 1;
      requesting.current = false;
      setOpening('failed');
    }, WAITING_STUCK_MS);
    return (): void => clearTimeout(timer);
  }, [waitingForCode]);

  useEffect(() => {
    if (!connected || opening !== 'idle') return undefined;
    if (recentHandoff(artifactId, Date.now())) {
      setOpening('returned');
      return undefined;
    }
    return whenShown(open);
  }, [artifactId, connected, open, opening]);

  const stuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submittedCode = useRef<string | null>(null);
  useEffect(() => {
    if (handoff === null) return undefined;
    if (submittedCode.current !== handoff.code) {
      submittedCode.current = handoff.code;
      formRef.current?.submit();
    }
    stuckTimer.current = setTimeout(() => {
      stuckTimer.current = null;
      setHandoff(null);
      setOpening('failed');
    }, HANDOFF_STUCK_MS);
    return (): void => {
      if (stuckTimer.current !== null) clearTimeout(stuckTimer.current);
      stuckTimer.current = null;
    };
  }, [handoff]);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted) return;
      if (stuckTimer.current !== null) clearTimeout(stuckTimer.current);
      stuckTimer.current = null;
      setHandoff(null);
      setOpening((current) => (current === 'opening' ? 'returned' : current));
    };
    window.addEventListener('pageshow', onPageShow);
    return (): void => window.removeEventListener('pageshow', onPageShow);
  }, []);

  const outside = isOutsideSharedArtifactAudience(artifact.owner, viewer);
  const byline = outside
    ? null
    : sharedArtifactByline(artifact, viewer, Date.now());
  const copyLink = (): void => {
    void host
      .copyText(host.absoluteUrl(sharedArtifactSharePath(artifactId)))
      .then(copy.show);
  };
  const menuItems: DetailMoreMenuItem[] = [
    {
      id: 'copy-link',
      label: SHARED_ARTIFACT_COPY.menuCopyLink,
      icon: <LinkIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-copy-link',
      onSelect: copyLink,
    },
  ];
  if (client !== null && canRenameSharedArtifact(host, artifact))
    menuItems.push({
      id: 'rename',
      label: SHARED_ARTIFACT_COPY.menuRename,
      icon: <Pencil size="sm" aria-hidden />,
      testId: 'shared-artifact-rename',
      onSelect: (): void => setRenaming(true),
    });
  if (client !== null && canReportSharedArtifact(artifact))
    menuItems.push({
      id: 'report',
      label: SHARED_ARTIFACT_COPY.menuReport,
      icon: <AlertTriangle size="sm" aria-hidden />,
      testId: 'shared-artifact-report',
      onSelect: (): void => setReporting(true),
    });
  if (client !== null && artifact.permissions.canTakedown)
    menuItems.push({
      id: 'take-down',
      label: SHARED_ARTIFACT_COPY.menuTakeDown,
      icon: <EyeOffIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-take-down',
      destructive: true,
      onSelect: (): void => setTakingDown(true),
    });

  const actions = (
    <>
      {copy.status !== null && (
        <span
          className="hidden text-xs fg-tertiary sm:inline"
          data-testid="shared-artifact-copy-status"
        >
          {copy.status}
        </span>
      )}
      {!signedIn && (
        <Button
          href={host.signInHref(sharedArtifactSharePath(artifactId))}
          variant="secondary"
          size="compact"
          data-testid="shared-artifact-header-sign-in"
        >
          {SHARED_ARTIFACT_COPY.signInAction}
        </Button>
      )}
      {host.share !== undefined && (
        <ShareActionButton
          placement="detail"
          ariaLabel={SHARED_ARTIFACT_COPY.shareAction}
          shareState={shareState}
          buttonRef={shareButtonRef}
          expanded={sharing}
          onClick={(): void => setSharing((value) => !value)}
          dataTestId="shared-artifact-share"
        />
      )}
      <SharedArtifactViewerMoreMenu title={artifact.title} items={menuItems} />
    </>
  );

  let panel: JSX.Element;
  if (!connected)
    panel = (
      <SharedArtifactStatePanel
        testId="live-artifact-offline"
        title={LIVE_ARTIFACT_COPY.offlineTitle}
        body={LIVE_ARTIFACT_COPY.offlineBody}
        action={
          <Button
            type="button"
            variant="secondary"
            size="compact"
            onClick={onReload}
            data-testid="live-artifact-offline-retry"
          >
            {LIVE_ARTIFACT_COPY.offlineRetry}
          </Button>
        }
      />
    );
  else if (opening === 'failed' || opening === 'returned')
    panel = (
      <SharedArtifactStatePanel
        testId={
          opening === 'failed'
            ? 'live-artifact-open-failed'
            : 'live-artifact-returned'
        }
        title={
          opening === 'failed'
            ? LIVE_ARTIFACT_COPY.handoffFailedTitle
            : LIVE_ARTIFACT_COPY.runningTitle
        }
        body={
          opening === 'failed'
            ? LIVE_ARTIFACT_COPY.handoffFailedBody
            : LIVE_ARTIFACT_COPY.runningBody
        }
        action={
          <Button
            type="button"
            variant="primary"
            size="compact"
            onClick={open}
            data-testid="live-artifact-open"
          >
            {opening === 'failed'
              ? LIVE_ARTIFACT_COPY.handoffFailedRetry
              : LIVE_ARTIFACT_COPY.openAction}
          </Button>
        }
      />
    );
  else
    return (
      <LiveArtifactWaitingPage
        label={LIVE_ARTIFACT_COPY.openingLabel}
        connected
      >
        {handoff !== null && (
          <form
            ref={formRef}
            method="post"
            action={handoff.action}
            className="hidden"
            data-testid="live-artifact-handoff"
          >
            <input type="hidden" name="code" value={handoff.code} />
          </form>
        )}
      </LiveArtifactWaitingPage>
    );

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-testid="live-artifact-viewer"
      data-live-connected={connected ? 'true' : 'false'}
    >
      <SharedArtifactViewerBar
        chrome={host.chrome}
        viewer={viewer}
        actions={actions}
      >
        <SharedArtifactViewerTitle
          title={artifact.title}
          pages={null}
          sitePage={NO_PAGES}
        />
        <SharedArtifactViewerByline byline={byline} outside={outside} />
      </SharedArtifactViewerBar>
      <span className="sr-only" role="status" aria-live="polite">
        {copy.status ?? ''}
      </span>
      <main className="flex min-h-0 flex-1 flex-col">{panel}</main>
      <SharedArtifactViewerFooter
        chrome={host.chrome}
        outside={outside}
        signedIn={signedIn}
      />
      {sharing && host.share !== undefined && client !== null && (
        <SharedArtifactShareDialog
          subject={{ artifact }}
          client={client}
          share={host.share}
          absoluteUrl={host.absoluteUrl}
          copyText={host.copyText}
          onArtifact={(updated): void => {
            if (updated.kind === 'live') onArtifact(updated);
            else onReload();
          }}
          onReload={onReload}
          onUnshared={(): void => onLoad({ status: 'unshared' })}
          onClose={(): void => setSharing(false)}
          anchorRef={shareButtonRef}
          viewer={viewer}
        />
      )}
      {renaming && client !== null && (
        <SharedArtifactRenameDialog
          client={client}
          artifact={artifact}
          onRenamed={(updated): void => {
            if (updated.kind === 'live') onArtifact(updated);
            else onReload();
          }}
          onClose={(): void => setRenaming(false)}
        />
      )}
      {reporting && client !== null && (
        <SharedArtifactReportDialog
          client={client}
          artifactId={artifactId}
          onClose={(): void => setReporting(false)}
        />
      )}
      {takingDown && client !== null && (
        <SharedArtifactTakedownDialog
          client={client}
          artifactId={artifactId}
          mode="take_down"
          live
          onDone={(updated): void => {
            setTakingDown(false);
            if (updated.kind === 'live') onArtifact(updated);
            else onReload();
          }}
          onReload={(): void => {
            setTakingDown(false);
            onReload();
          }}
          onCancel={(): void => setTakingDown(false)}
        />
      )}
    </div>
  );
}
