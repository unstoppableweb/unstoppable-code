'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  useWebCoreReadKey,
  WebCoreCloudChatsContext,
} from '@/components/chat/web-core-cloud-chat-thread';
import {
  FindableFileViewer,
  fileRenderKindForMediaType,
  type FileRichDocumentSlot,
  type FileLineReveal,
} from '@canopy/ui-app';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { resolveSavedDeliverableMetadata } from '@/lib/cloud-client/saved-deliverable-preview';
import {
  parseDeliverableLocator,
  type CloudDeliverableFile,
} from '@/lib/cloud-client/cloud-deliverables';
import { resolveCloudDocumentBytes } from '@/lib/cloud-client/document-bytes';
import {
  SavedImagePreview,
  isSavedPreviewImageType,
} from './saved-image-preview';

const TEXT_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/yaml',
  'application/x-yaml',
  'application/sql',
]);

export function RemoteControlSavedDeliverableViewer({
  request,
  reveal,
  unsupportedFileAction,
  renderRichDocument,
}: {
  readonly request: RemoteControlFileReadPayload;
  readonly reveal?: FileLineReveal;
  readonly unsupportedFileAction: ReactNode;
  readonly renderRichDocument: (slot: FileRichDocumentSlot) => ReactNode;
}): JSX.Element {
  const client = useCanopyClient();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const locator = parseDeliverableLocator(request.relativePath);
  const key = JSON.stringify([
    request.projectId,
    request.worktreeId,
    request.fileRootLocalId,
    locator?.chatId,
    locator?.deliverableId,
    locator?.filename,
  ]);
  const [state, setState] = useState<{
    key: string;
    file?: CloudDeliverableFile;
    error?: true;
  } | null>(null);
  // A new connection or a refusal reads again, so a preview whose metadata or
  // bytes failed while it was down recovers.
  const webCoreReadKey = useWebCoreReadKey(webCore);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void resolveSavedDeliverableMetadata(
      client,
      request,
      controller.signal,
      webCore,
    ).then(
      (file) => {
        if (active) setState({ key, file });
      },
      () => {
        if (active) setState({ key, error: true });
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
    // The immutable selection key owns this request, independent of tree refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, webCoreReadKey]);
  const file = state?.key === key ? state.file : undefined;
  const mediaType = file?.mediaType.split(';')[0].trim().toLowerCase() ?? '';
  // Each metadata read answers a new file, so the bytes follow its re-read.
  const resolveBytes = useCallback(
    (input: RemoteControlFileReadPayload, signal: AbortSignal) =>
      resolveCloudDocumentBytes(input, signal, file, { webCore }),
    [file, webCore],
  );
  const renderImage = useCallback(
    ({ bytes, displayName, onRenderFailure }: FileRichDocumentSlot) => (
      <SavedImagePreview
        bytes={bytes}
        mediaType={mediaType}
        fileName={displayName}
        onRenderFailure={onRenderFailure}
      />
    ),
    [mediaType],
  );
  const renderKind = useMemo(() => {
    const richKind = fileRenderKindForMediaType(mediaType, file?.filename);
    if (richKind !== undefined) return richKind;
    if (isSavedPreviewImageType(mediaType)) return 'image';
    if (mediaType.startsWith('text/') || TEXT_TYPES.has(mediaType)) {
      if (
        mediaType === 'text/markdown' ||
        /\.(md|mdx|markdown)$/i.test(file?.filename ?? '')
      )
        return 'markdown';
      if (mediaType === 'text/html' || /\.html?$/i.test(file?.filename ?? ''))
        return 'html';
      return 'code';
    }
    return null;
  }, [mediaType, file?.filename]);
  const name = locator?.filename ?? 'Saved file';
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="saved-deliverable-viewer"
    >
      {file === undefined ? (
        <div
          className="flex min-h-0 flex-1 items-center justify-center p-6 text-s fg-secondary"
          role="status"
        >
          {state?.key === key && state.error
            ? 'Couldn’t load the saved file for preview.'
            : 'Loading saved file…'}
        </div>
      ) : renderKind === null ? (
        <div
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-s fg-secondary"
          data-testid="saved-file-unsupported"
        >
          <p>Unsupported file type</p>
          <p>{name} cannot be previewed. Download to open this file.</p>
          {unsupportedFileAction}
        </div>
      ) : (
        <FindableFileViewer
          findScope={{ key: request.relativePath, title: name }}
          supportedDocumentKinds={['pdf', 'docx', 'xlsx', 'pptx', 'video']}
          key={key}
          request={request}
          revealLine={reveal}
          requestRenderKind={renderKind}
          documentDisplayName={name}
          resolveDocumentBytes={resolveBytes}
          renderRichDocument={renderRichDocument}
          renderImageDocument={renderImage}
          // The panel's chrome row owns the filename; naming it again here
          // would be the third of four copies this viewer used to stack up.
          renderPathBreadcrumb={() => null}
          unsupportedFileAction={unsupportedFileAction}
          previewByteBudget={1024 * 1024}
        />
      )}
    </div>
  );
}
