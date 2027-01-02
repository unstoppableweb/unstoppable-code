'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import {
  useSharedArtifact,
  useSharedArtifactContent,
  type SharedArtifactContentState,
  type SharedArtifactInitialState,
} from '@canopy/app-state/shared-artifacts';
import type {
  LiveArtifact,
  SharedArtifact,
} from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  sharedArtifactSharePath,
  sharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';
import {
  Button,
  ShareActionButton,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  AlertTriangle,
  EyeOffIcon,
  LinkIcon,
  MaximizeIcon,
  Pencil,
  RefreshCw,
} from '@canopy/ui-shared/icons/AppIcons';
import { LiveArtifactViewer } from './LiveArtifactViewer';
import {
  LoadErrorPanel,
  NoAccessPanel,
  SignInPanel,
  TakenDownArtifact,
  UnavailablePanel,
  UnsharedPanel,
  ViewerPage,
  useCopyStatus,
} from './shared-artifact-viewer-parts';
import { DialogModal, Notice } from '@canopy/ui-shared/primitives';
import { useSharedArtifactShareState } from './shared-artifact-people-presence';
import { SharedArtifactContent } from './SharedArtifactContent';
import { SharedArtifactRenameDialog } from './SharedArtifactRenameDialog';
import { SharedArtifactReportDialog } from './SharedArtifactReportDialog';
import { SharedArtifactShareDialog } from './SharedArtifactShareDialog';
import { SharedArtifactTakedownDialog } from './SharedArtifactTakedownDialog';
import { SharedArtifactLoadingPanel } from './SharedArtifactStatePanel';
import {
  SharedArtifactViewerBar,
  SharedArtifactViewerByline,
  SharedArtifactViewerFooter,
  SharedArtifactViewerMoreMenu,
  SharedArtifactViewerTitle,
  sharedArtifactByline,
} from './SharedArtifactViewerHeader';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import {
  canRenameSharedArtifact,
  canReportSharedArtifact,
  deriveSharedArtifactViewerState,
  isOutsideSharedArtifactAudience,
  showsSharedArtifactPausedNotice,
} from './shared-artifact-view-model';
import {
  useSharedArtifactsHost,
  type SharedArtifactSiteLocation,
  type SharedArtifactSitePageHost,
  type SharedArtifactsHost,
} from './shared-artifacts-host';
import { useSharedArtifactSiteBundle } from './useSharedArtifactSiteBundle';
import { useSharedArtifactUpdate } from './useSharedArtifactUpdate';

export interface SharedArtifactViewerProps {
  readonly artifactId: string;
  readonly initial?: SharedArtifactInitialState;
  readonly initialLive?: LiveArtifact;
}

const ENTRY: SharedArtifactSiteLocation = { path: null, fragment: null };

export function SharedArtifactViewer(
  props: SharedArtifactViewerProps,
): JSX.Element {
  const host = useSharedArtifactsHost();
  if (host === null) return <UnavailablePanel />;
  if (props.initialLive !== undefined)
    return (
      <LiveArtifactViewer
        artifactId={props.artifactId}
        initial={props.initialLive}
        host={host}
      />
    );
  return <SharedArtifactViewerWithHost {...props} host={host} />;
}

function SharedArtifactViewerWithHost({
  artifactId,
  initial,
  host,
}: Omit<SharedArtifactViewerProps, 'initialLive'> & {
  readonly host: SharedArtifactsHost;
}): JSX.Element {
  const client = host.capabilities.view ? host.client : null;
  const { load, reload, applyArtifact, applyResult, markUnshared } =
    useSharedArtifact(client, artifactId, initial);
  const state = deriveSharedArtifactViewerState({
    view: host.capabilities.view,
    hasClient: client !== null,
    load,
    signedIn: host.viewer.signedIn,
  });
  const readyArtifact = state.status === 'ready' ? state.artifact : null;
  const { content, retry } = useSharedArtifactContent(client, readyArtifact, {
    onArtifactRefreshed: applyResult,
  });
  const reloadSoon = useCallback((): void => {
    void reload();
  }, [reload]);
  const [localLocation, setLocalLocation] =
    useState<SharedArtifactSiteLocation>(ENTRY);
  const sitePage: SharedArtifactSitePageHost = host.sitePage ?? {
    ...localLocation,
    navigate: setLocalLocation,
  };

  const bar = (
    <SharedArtifactViewerBar chrome={host.chrome} viewer={host.viewer} />
  );
  const statePage = (panel: ReactNode): JSX.Element => (
    <ViewerPage bar={bar}>{panel}</ViewerPage>
  );

  if (state.status === 'ready' && client !== null)
    return (
      <ReadyArtifact
        artifact={state.artifact}
        host={host}
        client={client}
        content={content}
        sitePage={sitePage}
        onRetry={retry}
        onArtifact={applyArtifact}
        onReload={reloadSoon}
        onUnshared={markUnshared}
      />
    );
  switch (state.status) {
    case 'unavailable':
    case 'ready':
      return statePage(<UnavailablePanel />);
    case 'unshared':
      return statePage(<UnsharedPanel />);
    case 'loading':
      return statePage(
        <SharedArtifactLoadingPanel label={SHARED_ARTIFACT_COPY.loading} />,
      );
    case 'signIn':
      return statePage(
        <SignInPanel
          href={host.signInHref(
            sharedArtifactSitePagePath(
              artifactId,
              sitePage.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
            ),
          )}
        />,
      );
    case 'noAccess':
      return statePage(<NoAccessPanel />);
    case 'error':
      return statePage(<LoadErrorPanel onRetry={reloadSoon} />);
    case 'takenDown':
      return statePage(
        <TakenDownArtifact
          artifact={state.artifact}
          host={host}
          onArtifact={(updated): void => {
            if (updated.kind !== 'live') applyArtifact(updated);
          }}
          onReload={reloadSoon}
        />,
      );
  }
}

function noNotify(): void {}

function ReadyArtifact({
  artifact,
  host,
  client,
  content,
  sitePage,
  onRetry,
  onArtifact,
  onReload,
  onUnshared,
}: {
  readonly artifact: SharedArtifact;
  readonly host: SharedArtifactsHost;
  readonly client: SharedArtifactsClient;
  readonly content: SharedArtifactContentState;
  readonly sitePage: SharedArtifactSitePageHost;
  readonly onRetry: () => void;
  readonly onArtifact: (artifact: SharedArtifact) => void;
  readonly onReload: () => void;
  readonly onUnshared: () => void;
}): JSX.Element {
  const [sharing, setSharing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [takingDown, setTakingDown] = useState(false);
  const [fullScreen, setFullScreen] = useState(false);
  const copy = useCopyStatus();
  const update = useSharedArtifactUpdate({
    client,
    notify: host.share?.notify ?? noNotify,
    onUpdated: onArtifact,
  });
  const site = useSharedArtifactSiteBundle(artifact.kind, content);
  const shareState = useSharedArtifactShareState(
    artifact,
    client.people ?? null,
  );

  const setDocumentTitle = host.chrome?.setDocumentTitle;
  useEffect(() => {
    if (setDocumentTitle === undefined) return undefined;
    setDocumentTitle(artifact.title);
    return (): void => setDocumentTitle(null);
  }, [artifact.title, setDocumentTitle]);

  const { viewer } = host;
  const outside = isOutsideSharedArtifactAudience(artifact.owner, viewer);
  const byline = outside
    ? null
    : sharedArtifactByline(artifact, viewer, Date.now());
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const canShare = host.share !== undefined;

  const exitFullScreen = useCallback((): void => setFullScreen(false), []);
  const copyLink = (): void => {
    void host
      .copyText(host.absoluteUrl(sharedArtifactSharePath(artifact.id)))
      .then(copy.show);
  };

  const menuItems: DetailMoreMenuItem[] = [
    {
      id: 'full-screen',
      label: SHARED_ARTIFACT_COPY.menuFullScreen,
      icon: <MaximizeIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-full-screen',
      onSelect: (): void => setFullScreen(true),
    },
    {
      id: 'copy-link',
      label: SHARED_ARTIFACT_COPY.menuCopyLink,
      icon: <LinkIcon size="sm" aria-hidden />,
      testId: 'shared-artifact-copy-link',
      onSelect: copyLink,
    },
  ];
  if (canRenameSharedArtifact(host, artifact))
    menuItems.push({
      id: 'rename',
      label: SHARED_ARTIFACT_COPY.menuRename,
      icon: <Pencil size="sm" aria-hidden />,
      testId: 'shared-artifact-rename',
      disabled: update.isUpdating(artifact.id),
      onSelect: (): void => setRenaming(true),
    });
  if (artifact.permissions.canEdit && update.available)
    menuItems.push({
      id: 'update',
      label: SHARED_ARTIFACT_COPY.menuUpdate,
      icon: <RefreshCw size="sm" aria-hidden />,
      testId: 'shared-artifact-update',
      disabled: update.isUpdating(artifact.id),
      onSelect: (): void => update.update(artifact),
    });
  if (canReportSharedArtifact(artifact))
    menuItems.push({
      id: 'report',
      label: SHARED_ARTIFACT_COPY.menuReport,
      icon: <AlertTriangle size="sm" aria-hidden />,
      testId: 'shared-artifact-report',
      onSelect: (): void => setReporting(true),
    });
  if (artifact.permissions.canTakedown)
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
      {!viewer.signedIn && (
        <Button
          href={host.signInHref(
            sharedArtifactSitePagePath(
              artifact.id,
              sitePage.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
            ),
          )}
          variant="secondary"
          size="compact"
          data-testid="shared-artifact-header-sign-in"
        >
          {SHARED_ARTIFACT_COPY.signInAction}
        </Button>
      )}
      {canShare && (
        <ShareActionButton
          placement="detail"
          ariaLabel={SHARED_ARTIFACT_COPY.shareAction}
          shareState={shareState}
          buttonRef={shareButtonRef}
          expanded={sharing}
          onClick={(): void => setSharing((open) => !open)}
          dataTestId="shared-artifact-share"
        />
      )}
      <SharedArtifactViewerMoreMenu title={artifact.title} items={menuItems} />
    </>
  );

  const body = (
    <SharedArtifactContent
      artifact={artifact}
      content={content}
      host={host}
      site={site}
      sitePage={sitePage}
      onRetry={onRetry}
    />
  );

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-testid="shared-artifact-viewer"
    >
      <SharedArtifactViewerBar
        chrome={host.chrome}
        viewer={viewer}
        actions={actions}
      >
        <SharedArtifactViewerTitle
          title={artifact.title}
          pages={site?.ok === true ? site.bundle.pages : null}
          sitePage={sitePage}
        />
        <SharedArtifactViewerByline byline={byline} outside={outside} />
      </SharedArtifactViewerBar>
      <span className="sr-only" role="status" aria-live="polite">
        {copy.status ?? ''}
      </span>
      <main className="flex min-h-0 flex-1 flex-col">
        {showsSharedArtifactPausedNotice(artifact) && (
          <div className="px-3 pt-3">
            <Notice intent="attention" data-testid="shared-artifact-paused">
              {SHARED_ARTIFACT_COPY.pausedNotice}
            </Notice>
          </div>
        )}
        {fullScreen ? null : body}
      </main>
      <SharedArtifactViewerFooter
        chrome={host.chrome}
        outside={outside}
        signedIn={viewer.signedIn}
      />
      {fullScreen && (
        <DialogModal
          title={artifact.title}
          onClose={exitFullScreen}
          maxWidth="full"
          height="calc(100dvh - 2rem)"
          inset="flush"
          dataTestId="shared-artifact-full-screen-overlay"
        >
          <div className="flex h-full min-h-0 flex-col">
            {outside && (
              <p className="px-6 pb-3 text-xs fg-tertiary">
                {SHARED_ARTIFACT_COPY.userGeneratedCaption}
              </p>
            )}
            <div className="flex min-h-0 flex-1 flex-col">{body}</div>
          </div>
        </DialogModal>
      )}
      {sharing && host.share !== undefined && (
        <SharedArtifactShareDialog
          subject={{ artifact }}
          client={client}
          share={host.share}
          absoluteUrl={host.absoluteUrl}
          copyText={host.copyText}
          onArtifact={(updated): void => {
            if (updated.kind !== 'live') onArtifact(updated);
          }}
          onReload={onReload}
          onUnshared={onUnshared}
          onClose={(): void => setSharing(false)}
          anchorRef={shareButtonRef}
          viewer={viewer}
        />
      )}
      {renaming && (
        <SharedArtifactRenameDialog
          client={client}
          artifact={artifact}
          onRenamed={(updated): void => {
            if (updated.kind !== 'live') onArtifact(updated);
          }}
          onClose={(): void => setRenaming(false)}
        />
      )}
      {reporting && (
        <SharedArtifactReportDialog
          client={client}
          artifactId={artifact.id}
          onClose={(): void => setReporting(false)}
        />
      )}
      {takingDown && (
        <SharedArtifactTakedownDialog
          client={client}
          artifactId={artifact.id}
          mode="take_down"
          onDone={(updated): void => {
            setTakingDown(false);
            if (updated.kind !== 'live') onArtifact(updated);
          }}
          onReload={(): void => {
            setTakingDown(false);
            onReload();
          }}
          onCancel={(): void => setTakingDown(false)}
        />
      )}
      {update.confirmation}
    </div>
  );
}
