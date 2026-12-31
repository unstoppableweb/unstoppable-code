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

/** The file viewer's locator, as the viewer reads the file. */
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

/** The last segment of a relative path. */
function lastSegment(relativePath: string): string {
  const segments = pathSegments(relativePath);
  return segments[segments.length - 1] ?? relativePath;
}

/**
 * The folder an `index.html` sits in, when it can be shared as a site
 * (CAN-8079, R8): the file is named `index.html` and isn't at the worktree
 * root. Null otherwise.
 */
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

/**
 * Whether a file can be shared as an artifact: HTML, Markdown, an image or a
 * PDF, by its extension. The file viewer's Share button and the file tree's
 * row both follow it (CAN-8219).
 */
export function canShareFileAsArtifact(relativePath: string): boolean {
  return sharedArtifactKindForFileName(relativePath) !== undefined;
}

type ShareChoice = 'file' | 'site';

/**
 * Share in the file viewer header (CAN-8018). Renders only for an HTML,
 * Markdown, image or PDF file, and follows the Share control states
 * (`useSharedArtifactShareControl`): the host's capability decides, never
 * the host's identity. The file is shared as saved on disk.
 *
 * It is the labeled Share button that shows who can open the file's
 * artifact (CAN-8230).
 *
 * The in-app browser's Share mounts it too, for a page from this worktree,
 * under its own `dataTestId`.
 *
 * For an `index.html` below the worktree root (CAN-8079) it opens a menu:
 * share its folder as a site (listed first), or share this file. A page's
 * local stylesheets and scripts are inlined only in a site share, so the
 * folder is what people viewing the page usually mean. The two are separate
 * sources, so each opens its own dialog, which finds its own earlier share.
 * The menu belongs to the file it was opened for: when the mount moves to
 * another file, it closes and stays closed.
 */
export function ShareAsArtifactButton({
  file,
  onShare,
  dataTestId = SHARE_AS_ARTIFACT_TEST_ID,
  placement = 'detail',
}: {
  readonly file: ShareAsArtifactFile;
  /** The Share button's look: see `SharedArtifactShareButton`. */
  readonly placement?: 'detail' | 'toolbar';
  /** The Share button's test id; the menu rows keep their own on every host. */
  readonly dataTestId?: string;
  /**
   * Absent where the host has no share dialog; the control then hides.
   * `anchor` is the Share button, for a panel anchored to it.
   */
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
  // Reset during render: a menu opened for another file must not reopen.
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
          // The folder first: people viewing an index.html mean the site.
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
        // The index.html site menu says it opens a menu, and whether it is
        // open (CAN-8241).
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
