import { useMemo, useState, type JSX, type RefObject } from 'react';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import type { LiveArtifactWorkspace } from '@canopy/protocol/shared-artifacts';
import {
  LiveArtifactShareButton,
  LiveArtifactSourceShareDialog,
  ShareAsArtifactButton,
  liveArtifactPagePort,
  useSharedArtifactShareControl,
  useSharedArtifactsHost,
  type LiveArtifactShareRequest,
} from '@canopy/ui-app/shared-artifacts';
import {
  fileUrlToAbsolutePath,
  isBrowserRenderedFile,
} from '@/lib/openFileInBrowserPanel';
import { useWorkspaceFileShareSource } from '@/lib/shared-artifacts/workspace-file-share-source';
import {
  requestShare,
  useArtifactShareHostAvailable,
} from '@/stores/shareRequestStore';

export function BrowserShareButton({
  snapshot,
}: {
  readonly snapshot: BrowserSessionSnapshot;
}): JSX.Element | null {
  if (liveArtifactPagePort(snapshot.url) !== null)
    return <BrowserLiveArtifactShareButton snapshot={snapshot} />;
  return <BrowserFileShareButton snapshot={snapshot} />;
}

function BrowserFileShareButton({
  snapshot,
}: {
  readonly snapshot: BrowserSessionSnapshot;
}): JSX.Element | null {
  const shareHostAvailable = useArtifactShareHostAvailable();
  const control = useSharedArtifactShareControl(shareHostAvailable);
  const path = fileUrlToAbsolutePath(snapshot.url);
  const page = path !== null && isBrowserRenderedFile(path) ? path : null;
  const source = useWorkspaceFileShareSource(
    snapshot.projectId,
    snapshot.worktreeId,
    page,
    control.state !== 'hidden',
  );
  if (control.state === 'hidden') return null;
  if (source === null || source.type !== 'workspaceFile') return null;
  return (
    <ShareAsArtifactButton
      file={{
        projectId: source.projectId,
        worktreeId: source.worktreeId,
        ...(source.repoId === undefined ? {} : { repoId: source.repoId }),
        ...(source.fileRootLocalId === undefined
          ? {}
          : { fileRootLocalId: source.fileRootLocalId }),
        relativePath: source.relativePath,
      }}
      dataTestId="browser-share"
      placement="toolbar"
      {...(shareHostAvailable
        ? {
            onShare: (shared, title, anchor): void => {
              requestShare(
                { kind: 'artifact', source: shared, title },
                {
                  source: 'browser_preview',
                  ...(anchor === null ? {} : { anchor }),
                  ...(anchor !== null && anchor.ownerDocument !== document
                    ? { ownerDocument: anchor.ownerDocument }
                    : {}),
                },
              );
            },
          }
        : {})}
    />
  );
}

function snapshotWorkspace(
  snapshot: Pick<BrowserSessionSnapshot, 'projectId' | 'worktreeId'>,
): LiveArtifactWorkspace {
  const botId = botIdForProjectId(snapshot.projectId);
  return botId === null
    ? {
        kind: 'project',
        projectId: snapshot.projectId,
        taskId: snapshot.worktreeId,
      }
    : { kind: 'bot', botId, taskId: snapshot.worktreeId };
}

function isRendererPort(port: number): boolean {
  const { protocol, port: own } = window.location;
  return (
    (protocol === 'http:' || protocol === 'https:') && Number(own) === port
  );
}

interface OpenLiveShare {
  readonly request: LiveArtifactShareRequest;
  readonly anchor: HTMLElement | null;
}

function BrowserLiveArtifactShareButton({
  snapshot,
}: {
  readonly snapshot: BrowserSessionSnapshot;
}): JSX.Element | null {
  const host = useSharedArtifactsHost();
  const [open, setOpen] = useState<OpenLiveShare | null>(null);
  const anchor = open?.anchor ?? null;
  const anchorRef = useMemo(
    (): RefObject<HTMLElement | null> | undefined =>
      anchor !== null && anchor.isConnected ? { current: anchor } : undefined,
    [anchor],
  );
  const ownerDocument =
    anchor !== null && anchor.ownerDocument !== document
      ? anchor.ownerDocument
      : undefined;
  return (
    <>
      <LiveArtifactShareButton
        page={{
          url: snapshot.url,
          title: snapshot.title,
          workspace: snapshotWorkspace(snapshot),
        }}
        isAppPort={isRendererPort}
        onShare={(request, pressed): void => {
          setOpen({ request, anchor: pressed });
        }}
      />
      {open !== null && host !== null && (
        <LiveArtifactSourceShareDialog
          key={`${open.request.source.port}:${open.request.moveArtifactId ?? ''}`}
          host={host}
          source={open.request.source}
          title={open.request.title}
          {...(open.request.moveArtifactId === undefined
            ? {}
            : { moveArtifactId: open.request.moveArtifactId })}
          onClose={(): void => setOpen(null)}
          {...(anchorRef === undefined ? {} : { anchorRef })}
          {...(ownerDocument === undefined ? {} : { ownerDocument })}
        />
      )}
    </>
  );
}
