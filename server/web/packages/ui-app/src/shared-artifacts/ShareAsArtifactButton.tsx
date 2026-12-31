'use client';

import { useRef, useState, type JSX } from 'react';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  sharedArtifactKindForFileName,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  MENU_GAP,
  Menu,
  SHARE_ACTION_LABEL,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { useSharedArtifactShareControl } from './share-control';
import { SharedArtifactShareButton } from './SharedArtifactShareButton';

export interface ShareAsArtifactFile {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
  readonly fileRootLocalId?: string;
  readonly relativePath: string;
}

export const SHARE_AS_ARTIFACT_TEST_ID = 'file-viewer-share-artifact';
export const SHARE_AS_ARTIFACT_FILE_TEST_ID = 'file-viewer-share-artifact-file';
export const SHARE_AS_ARTIFACT_SITE_TEST_ID = 'file-viewer-share-artifact-site';

function pathSegments(relativePath: string): readonly string[] {
  return relativePath.split(/[\\/]/u).filter((segment) => segment !== '');
}

function lastSegment(relativePath: string): string {
  const segments = pathSegments(relativePath);
  return segments[segments.length - 1] ?? relativePath;
}

export function sharedArtifactSiteFolderOf(
  relativePath: string,
): string | null {
  const segments = pathSegments(relativePath);
  if (
    segments.length < 2 ||
    segments[segments.length - 1] !== SHARED_ARTIFACT_SITE_ENTRY_PATH
  )
    return null;
  return segments.slice(0, -1).join('/');
}

function sourceFor(
  file: ShareAsArtifactFile,
  type: 'workspaceFile' | 'workspaceFolder',
  relativePath: string,
): SharedArtifactSource {
  return {
    type,
    projectId: file.projectId,
    worktreeId: file.worktreeId,
    ...(file.repoId === undefined ? {} : { repoId: file.repoId }),
    ...(file.fileRootLocalId === undefined
      ? {}
      : { fileRootLocalId: file.fileRootLocalId }),
    relativePath,
  };
}

export function canShareFileAsArtifact(relativePath: string): boolean {
  return sharedArtifactKindForFileName(relativePath) !== undefined;
}

type ShareChoice = 'file' | 'site';

export function ShareAsArtifactButton({
  file,
  onShare,
  dataTestId = SHARE_AS_ARTIFACT_TEST_ID,
  placement = 'detail',
}: {
  readonly file: ShareAsArtifactFile;
  readonly placement?: 'detail' | 'toolbar';
  readonly dataTestId?: string;
  readonly onShare?: (
    source: SharedArtifactSource,
    title: string,
    anchor: HTMLElement | null,
  ) => void;
}): JSX.Element | null {
  const control = useSharedArtifactShareControl(onShare !== undefined);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const fileKey = [
    file.projectId,
    file.worktreeId,
    file.repoId ?? '',
    file.fileRootLocalId ?? '',
    file.relativePath,
  ].join('\u0000');
  const [menuFor, setMenuFor] = useState<string | null>(null);
  if (menuFor !== null && menuFor !== fileKey) setMenuFor(null);
  const menuOpen = menuFor === fileKey;
  const setMenuOpen = (open: boolean): void => {
    setMenuFor(open ? fileKey : null);
  };
  if (control.state === 'hidden') return null;
  if (!canShareFileAsArtifact(file.relativePath)) return null;
  const disabled = control.state === 'disabled';
  const siteFolder = sharedArtifactSiteFolderOf(file.relativePath);
  const fileSource = sourceFor(file, 'workspaceFile', file.relativePath);

  const shareFile = (): void => {
    onShare?.(fileSource, lastSegment(file.relativePath), anchorRef.current);
  };
  const shareSite = (folder: string): void => {
    onShare?.(
      sourceFor(file, 'workspaceFolder', folder),
      lastSegment(folder),
      anchorRef.current,
    );
  };
  const items: ActionMenuItem<ShareChoice>[] =
    siteFolder === null
      ? []
      : [
          {
            key: 'site',
            label: SHARED_ARTIFACT_COPY.shareFolderAsSite,
            icon: null,
            testId: SHARE_AS_ARTIFACT_SITE_TEST_ID,
            onSelect: (): void => shareSite(siteFolder),
          },
          {
            key: 'file',
            label: SHARED_ARTIFACT_COPY.shareThisFile,
            icon: null,
            testId: SHARE_AS_ARTIFACT_FILE_TEST_ID,
            onSelect: shareFile,
          },
        ];

  const onPress = (): void => {
    if (disabled || onShare === undefined) return;
    if (siteFolder === null) shareFile();
    else setMenuOpen(!menuOpen);
  };

  return (
    <>
      <SharedArtifactShareButton
        source={fileSource}
        control={control}
        ariaLabel={`${SHARE_ACTION_LABEL} ${lastSegment(file.relativePath)}`}
        buttonRef={anchorRef}
        {...(siteFolder === null ? {} : { expanded: menuOpen, popup: 'menu' })}
        dataTestId={dataTestId}
        placement={placement}
        onShare={onPress}
      />
      {siteFolder !== null && (
        <Menu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          anchorRef={anchorRef}
          placement="bottom-right"
          gap={MENU_GAP}
          interaction="menu"
          aria-label={SHARED_ARTIFACT_COPY.shareAsArtifact}
        >
          <ActionMenuRowStyle>
            <ActionMenuItems
              items={items}
              onSelect={(item): void => {
                setMenuOpen(false);
                item.onSelect?.();
              }}
            />
          </ActionMenuRowStyle>
        </Menu>
      )}
    </>
  );
}
