import { type JSX, useCallback, useEffect, useMemo, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  liveShareRangeFileMaxBytes,
  type LiveShareRangeFileKind,
} from '@canopy/protocol/live-share';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { FileDocumentView, type FileDocumentBytesResult } from '@canopy/ui-app';
import {
  CenteredLoadingSpinner,
  EmptyStateRow,
} from '@canopy/ui-shared/components';
import { useDesktopRichDocumentRenderer } from '@/lib/file-viewer/desktop-rich-document';

/*
 * A shared PDF, Word, Excel or PowerPoint file, or a video, as the owner's
 * computer serves it in ranges (CAN-10565, part 2). Main gives this view a
 * URL for the file; a document is fetched whole from it, up to 25 MiB, and
 * a video streams and seeks from it, up to 100 MiB. Rendered by the shared
 * document view, with desktop's own renderers.
 */

type MediaState =
  | { readonly status: 'opening' }
  /** `tooLarge`: a video past its limit, which the player can't say. */
  | {
      readonly status: 'open';
      readonly url: string;
      readonly tooLarge: boolean;
    }
  | { readonly status: 'failed' };

export function LiveShareRichFile({
  grantId,
  fileRootId,
  relativePath,
  kind,
  revision,
}: {
  readonly grantId: string;
  readonly fileRootId: string;
  readonly relativePath: string;
  readonly kind: LiveShareRangeFileKind;
  /** Bumped when the owner saves the file: a document reads it again. */
  readonly revision: number;
}): JSX.Element {
  const [media, setMedia] = useState<MediaState>({ status: 'opening' });
  const renderRichDocument = useDesktopRichDocumentRenderer();
  // A video keeps playing across saves; the stream fails on its own if the
  // file changed under it.
  const reopenKey = kind === 'video' ? 0 : revision;

  useEffect(() => {
    let active = true;
    let opened: string | null = null;
    // An open document stays on screen while its saved version opens.
    setMedia((current) =>
      current.status === 'open' ? current : { status: 'opening' },
    );
    void window.api.liveShare
      .viewer({ type: 'mediaOpen', grantId, fileRootId, relativePath })
      .then((result) => {
        const url =
          result.ok &&
          typeof result.value === 'object' &&
          result.value !== null &&
          'url' in result.value &&
          typeof result.value.url === 'string'
            ? result.value.url
            : null;
        if (url === null) {
          if (active) setMedia({ status: 'failed' });
          return;
        }
        opened = url;
        if (!active) {
          void close(grantId, url);
          return;
        }
        // A video is probed first: one byte, so a file past its limit shows
        // the too-large card rather than the player's own error.
        if (kind !== 'video') {
          setMedia({ status: 'open', url, tooLarge: false });
          return;
        }
        void fetch(url, { method: 'HEAD' }).then(
          (response) => {
            if (active)
              setMedia({
                status: 'open',
                url,
                tooLarge: response.status === 413,
              });
          },
          (error: unknown) => {
            reportClientAppError(error, { source: 'live-share-files' });
            if (active) setMedia({ status: 'failed' });
          },
        );
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-files' });
        if (active) setMedia({ status: 'failed' });
      });
    return (): void => {
      active = false;
      if (opened !== null) void close(grantId, opened);
    };
  }, [fileRootId, grantId, kind, relativePath, reopenKey]);

  const url = media.status === 'open' ? media.url : null;
  const tooLarge = media.status === 'open' && media.tooLarge;
  const request = useMemo<RemoteControlFileReadPayload>(
    () => ({
      projectId: `live-share/${grantId}`,
      worktreeId: fileRootId,
      fileRootLocalId: fileRootId,
      relativePath,
    }),
    [fileRootId, grantId, relativePath],
  );
  const resolveDocumentBytes = useCallback(
    async (
      _request: RemoteControlFileReadPayload,
      signal: AbortSignal,
    ): Promise<FileDocumentBytesResult> => {
      if (url === null) return { status: 'failed' };
      const maxBytes = liveShareRangeFileMaxBytes(kind);
      if (tooLarge) return { status: 'too-large', maxBytes };
      const response = await fetch(url, { signal });
      if (response.status === 413) return { status: 'too-large', maxBytes };
      if (!response.ok) return { status: 'failed' };
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > maxBytes) return { status: 'too-large', maxBytes };
      return { status: 'ready', bytes };
    },
    [kind, tooLarge, url],
  );
  const resolveVideoSrc = useCallback(
    (): string | null => (tooLarge ? null : url),
    [tooLarge, url],
  );

  if (media.status === 'failed')
    return <EmptyStateRow title="Couldn't load this file. Try again." />;
  if (url === null) return <CenteredLoadingSpinner spacing="section" />;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="live-share-rich-file"
      data-kind={kind}
    >
      <FileDocumentView
        request={request}
        renderKind={kind}
        resolveDocumentBytes={resolveDocumentBytes}
        resolveVideoSrc={resolveVideoSrc}
        renderRichDocument={renderRichDocument}
        displayName={relativePath.split('/').pop() ?? relativePath}
        documentRecoveryHint="Ask the owner to open it on their computer."
      />
    </div>
  );
}

function close(grantId: string, url: string): Promise<unknown> {
  return window.api.liveShare.viewer({ type: 'mediaClose', grantId, url });
}
