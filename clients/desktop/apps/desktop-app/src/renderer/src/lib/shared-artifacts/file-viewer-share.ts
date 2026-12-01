import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { requestShare } from '@/stores/shareRequestStore';

/**
 * Whether the file viewer's Share applies to an open file (CAN-8018): a file
 * on this computer as saved on disk, never a diff view or a read-only
 * recipient's copy. The file viewer's own Share and the top row's Share for
 * the focused file (CAN-8222) both read this, so the two can't drift. The
 * shared button still hides itself for unsupported kinds and when the
 * capability is off.
 */
export function fileViewerSharesFile({
  onThisComputer,
  readOnly,
  viewMode,
}: {
  readonly onThisComputer: boolean;
  readonly readOnly: boolean;
  readonly viewMode: string | null | undefined;
}): boolean {
  return onThisComputer && !readOnly && viewMode !== 'diff';
}

/**
 * Opens the share panel for an open file, as the file viewer's Share does
 * (`file_viewer`), anchored to the button that asked. A button in another
 * window passes that window's document.
 */
export function requestFileViewerShare(
  source: SharedArtifactSource,
  title: string,
  anchor: HTMLElement | null,
  ownerDocument?: Document,
): string | null {
  const shownIn = ownerDocument ?? anchor?.ownerDocument;
  return requestShare(
    { kind: 'artifact', source, title },
    {
      source: 'file_viewer',
      ...(shownIn !== undefined && shownIn !== document
        ? { ownerDocument: shownIn }
        : {}),
      ...(anchor === null ? {} : { anchor }),
    },
  );
}
