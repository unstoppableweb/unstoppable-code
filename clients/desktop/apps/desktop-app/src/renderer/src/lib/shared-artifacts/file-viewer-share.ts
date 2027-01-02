import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { requestShare } from '@/stores/shareRequestStore';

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
