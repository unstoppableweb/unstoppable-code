'use client';

import {
  ShareAsArtifactButton,
  useSharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import { createOfficeWorker } from './office/office-worker-factory';
import { createBinaryPreviewWorker } from './binary/binary-preview-worker-factory';

import {
  downloadCloudWorkspaceFileVersion,
  reportCloudWorkspaceFileUnavailable,
  CloudWorkspaceFileRequestError,
} from '@/lib/cloud-client/cloud-workspace-files';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type JSX,
} from 'react';
import dynamic from 'next/dynamic';
import { RemoteControlSavedDeliverableViewer } from './remote-control-saved-deliverable-viewer';
import { cloudFileRootOf } from './remote-control-file-tree-helpers';
import { SAVED_COPY_EXPLANATION } from './remote-control-files-status';
import { useReadWhenShown } from './use-read-when-shown';
import {
  SavedImagePreview,
  isSavedPreviewImageType,
} from './saved-image-preview';
import { useCanopyClient, useFileViewerStore } from '@canopy/app-state';
import { useBrandOptional } from '@/components/brand-provider';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import type { RemoteControlCodeViewerSelection } from '@canopy/protocol/remote-control/shell';
import {
  parseCloudChatAttachmentRelativePath,
  parseCloudWorkspaceFileRelativePath,
} from '@canopy/protocol/cloud-session';
export type { RemoteControlCodeViewerSelection } from '@canopy/protocol/remote-control/shell';
import {
  DiffViewer,
  FileViewerMoreMenu,
  FindableFileViewer,
  fileExtension,
  fileRenderKindForMediaType,
  type FileEditorSlot,
  type FileRichDocumentSlot,
} from '@canopy/ui-app';
import { resolveFileLineRange } from '@canopy/ui-shared/lib/file-line-range';
import { resolveWebPdfPreviewAssets } from './pdf-preview-assets';
import {
  LoadingRegion,
  Surface,
  Button,
  ErrorBanner,
  ErrorState,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { DownloadIcon } from '@canopy/ui-shared/icons/AppIcons';
import { isFilesOnlyRootId } from '@/lib/canopy-client/files-only-root-id';
import { downloadCloudAttachment } from '@/lib/cloud-client/cloud-attachments';
import { parseDeliverableLocator } from '@/lib/cloud-client/cloud-deliverables';
import type { DeliverableTreeChat } from '@/lib/cloud-client/deliverables-fallback';
import { resolveCloudDocumentBytes } from '@/lib/cloud-client/document-bytes';
import {
  cloudSandboxDownloadTarget,
  resolveCloudSandboxFileRequest,
} from '@/lib/cloud-client/cloud-sandbox-file-request';
import { downloadCloudDeliverable } from '@/lib/cloud/download-deliverable';
import {
  downloadCloudSandboxFile,
  isAbort,
} from '@/lib/cloud/download-sandbox-file';

const documentLoading = (): JSX.Element => (
  <div className="flex min-h-0 flex-1 items-center justify-center">
    <LoadingRegion layout="fill" />
  </div>
);

const DynamicPdfPreview = dynamic(
  () =>
    import('@canopy/ui-app/pdf-preview').then(
      (module) => module.FindablePdfPreview,
    ),
  { ssr: false, loading: documentLoading },
);
const DynamicDocxPreview = dynamic(
  () => import('@canopy/ui-rich/office').then((module) => module.DocxPreview),
  { ssr: false, loading: documentLoading },
);
const DynamicXlsxPreview = dynamic(
  () => import('@canopy/ui-rich/office').then((module) => module.XlsxPreview),
  { ssr: false, loading: documentLoading },
);

const DynamicPptxPreview = dynamic(
  () => import('@canopy/ui-rich/office').then((module) => module.PptxPreview),
  { ssr: false, loading: documentLoading },
);

const DynamicSqlitePreview = dynamic(
  () => import('@canopy/ui-rich/binary').then((module) => module.SqlitePreview),
  { ssr: false, loading: documentLoading },
);

const DynamicArchivePreview = dynamic(
  () =>
    import('@canopy/ui-rich/binary').then((module) => module.ArchivePreview),
  { ssr: false, loading: documentLoading },
);

const CLOUD_SANDBOX_PREVIEW_BYTE_BUDGET = 1024 * 1024;

const PREVIEW_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

export interface RemoteControlCodeViewerPanelProps {
  readonly selection: RemoteControlCodeViewerSelection;
  readonly onClose: () => void;
  readonly mobile?: boolean;
  readonly savedCopyChats?: readonly DeliverableTreeChat[];
  readonly rawViewLabel?: 'source' | 'edit';
}

function RemoteControlTextareaEditor(slot: FileEditorSlot): JSX.Element {
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const appliedReveal = useRef<string | null>(null);
  const line = slot.reveal?.line;
  const lineEnd = slot.reveal?.lineEnd;
  const revision = slot.reveal?.revision;
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const key =
      line === undefined
        ? null
        : `${slot.filePath}:${line}:${lineEnd ?? ''}:${revision ?? ''}`;
    if (key === null) {
      appliedReveal.current = null;
      if (editor) {
        editor.style.backgroundImage = '';
        delete editor.dataset.revealLine;
        delete editor.dataset.revealLineEnd;
      }
      return;
    }
    if (
      slot.revealReady === false ||
      editor === null ||
      line === undefined ||
      appliedReveal.current === key
    )
      return;
    appliedReveal.current = key;
    const range = resolveFileLineRange(editor.value, { line, lineEnd });
    const typing = editor.ownerDocument.activeElement === editor;
    if (!typing) editor.setSelectionRange(range.start, range.end);
    const style = getComputedStyle(editor);
    const measuredLineHeight = Number.parseFloat(style.lineHeight);
    const lineHeight =
      Number.isFinite(measuredLineHeight) && measuredLineHeight > 0
        ? measuredLineHeight
        : 20;
    const measuredPadding = Number.parseFloat(style.paddingTop);
    const padding = Number.isFinite(measuredPadding) ? measuredPadding : 0;
    const lineTop = padding + (range.line - 1) * lineHeight;
    const lineBottom = padding + range.lineEnd * lineHeight;
    editor.style.backgroundImage = `linear-gradient(to bottom, transparent ${lineTop}px, var(--bg-accent-subtle) ${lineTop}px, var(--bg-accent-subtle) ${lineBottom}px, transparent ${lineBottom}px)`;
    editor.style.backgroundAttachment = 'local';
    editor.dataset.revealLine = String(range.line);
    editor.dataset.revealLineEnd = String(range.lineEnd);
    if (
      typing &&
      lineTop >= editor.scrollTop &&
      lineTop + lineHeight <= editor.scrollTop + editor.clientHeight
    ) {
      return;
    }
    editor.scrollTop = Math.max(
      0,
      padding +
        (range.line - 1) * lineHeight -
        Math.max(0, (editor.clientHeight - lineHeight) / 2),
    );
  }, [slot.filePath, slot.value, slot.revealReady, line, lineEnd, revision]);
  const onChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    slot.onChange(event.currentTarget.value);
  };
  return (
    <textarea
      ref={editorRef}
      wrap="off"
      value={slot.value}
      onChange={onChange}
      spellCheck={false}
      aria-label={`Edit ${slot.filePath}`}
      data-testid="remote-control-file-editor"
      className="min-h-0 flex-1 resize-none overflow-auto bg-transparent px-4 py-3 font-mono text-xs leading-5 fg-primary/80 outline-none"
    />
  );
}

function renderRemoteControlTextareaEditor(slot: FileEditorSlot): JSX.Element {
  return <RemoteControlTextareaEditor {...slot} />;
}

type RemoteControlFileDownloadResult = void | {
  readonly status: string;
  readonly message?: string;
};

interface RemoteControlFileDownload {
  readonly key: string;
  readonly run: () => Promise<RemoteControlFileDownloadResult>;
  readonly failureMessage?: string;
}

const DOWNLOAD_FAILED = 'Download failed. Try again.';

function downloadResultError(
  result: RemoteControlFileDownloadResult,
  failureMessage: string,
): string | null {
  return result?.status === 'failed'
    ? (result.message ?? failureMessage)
    : null;
}

function useRemoteControlFileDownload(
  download: RemoteControlFileDownload | null,
): {
  readonly busy: boolean;
  readonly error: string | null;
  readonly start: () => void;
} {
  const key = download?.key ?? null;
  const [state, setState] = useState<{
    readonly key: string;
    readonly busy: boolean;
    readonly error: string | null;
  } | null>(null);
  if (state !== null && state.key !== key) setState(null);
  const downloadRef = useRef(download);
  useLayoutEffect(() => {
    downloadRef.current = download;
  });
  const generation = useRef(0);
  const inFlight = useRef<{
    readonly key: string;
    readonly generation: number;
  } | null>(null);
  useEffect(
    () => (): void => {
      generation.current += 1;
    },
    [key],
  );
  const start = useCallback((): void => {
    const current = downloadRef.current;
    if (current === null) return;
    if (
      inFlight.current?.key === current.key &&
      inFlight.current.generation === generation.current
    )
      return;
    const started = generation.current;
    const failureMessage = current.failureMessage ?? DOWNLOAD_FAILED;
    inFlight.current = { key: current.key, generation: started };
    setState({ key: current.key, busy: true, error: null });
    const settle = (error: string | null): void => {
      if (
        inFlight.current?.key === current.key &&
        inFlight.current.generation === started
      )
        inFlight.current = null;
      if (started !== generation.current) return;
      setState({ key: current.key, busy: false, error });
    };
    void current.run().then(
      (result): void => settle(downloadResultError(result, failureMessage)),
      (): void => settle(failureMessage),
    );
  }, []);
  const visible = state !== null && state.key === key ? state : null;
  return {
    busy: visible?.busy ?? false,
    error: visible?.error ?? null,
    start,
  };
}

function RemoteControlFileDownloadButton({
  onDownload,
  testId,
  failureMessage = DOWNLOAD_FAILED,
}: {
  readonly onDownload: () => Promise<RemoteControlFileDownloadResult>;
  readonly testId: string;
  readonly failureMessage?: string;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return (): void => {
      live.current = false;
    };
  }, []);
  const onClick = useCallback((): void => {
    setBusy(true);
    setError(null);
    void onDownload()
      .then((result): void => {
        if (!live.current) return;
        setError(downloadResultError(result, failureMessage));
      })
      .catch((): void => {
        if (live.current) setError(failureMessage);
      })
      .finally((): void => {
        if (live.current) setBusy(false);
      });
  }, [failureMessage, onDownload]);

  return (
    <span className="inline-flex items-center gap-2">
      <ErrorBanner
        errorSource="file-viewer-download-error"
        className="min-w-0"
        error={error}
        testId="file-viewer-download-error"
      />
      <Button
        size="compact"
        onClick={onClick}
        disabled={busy}
        data-testid={testId}
      >
        {busy ? 'Downloading…' : 'Download'}
      </Button>
    </span>
  );
}

export function RemoteControlCodeViewerPanel({
  selection,
  onClose,
  mobile = false,
  savedCopyChats,
  rawViewLabel = 'source',
}: RemoteControlCodeViewerPanelProps): JSX.Element {
  const client = useCanopyClient();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const appName = useBrandOptional()?.displayName;
  const accessEnded = useFileViewerStore(({ endedProjects }) => {
    if (selection.kind !== 'file')
      return endedProjects[selection.request.workspaceId];
    const { projectId, fileRootLocalId, repoId } = selection.request;
    return isFilesOnlyRootId(fileRootLocalId ?? repoId)
      ? undefined
      : endedProjects[projectId];
  });
  useReadWhenShown(selection.kind === 'file' ? selection.request : null);
  const resolveImageSrc = useCallback(
    async (
      request: RemoteControlCodeViewerSelection['request'],
    ): Promise<string | null> => {
      if ('source' in request) return null;
      const preview = await client.query('file.read', request);
      return preview.content.startsWith('data:image/') ? preview.content : null;
    },
    [client],
  );
  const sandboxRoot =
    selection.kind === 'file'
      ? cloudFileRootOf(
          selection.request.projectId,
          selection.request.fileRootLocalId,
        )
      : null;
  const deliverableLocator =
    sandboxRoot?.kind === 'sandbox' && selection.kind === 'file'
      ? parseDeliverableLocator(selection.request.relativePath)
      : null;
  const attachmentPath =
    selection.kind === 'file' && sandboxRoot?.kind === 'attachments'
      ? parseCloudChatAttachmentRelativePath(selection.request.relativePath)
      : null;
  const documentDisplayName = useMemo((): string | undefined => {
    if (selection.kind !== 'file') return undefined;
    if (sandboxRoot?.kind === 'workspace-files')
      return (
        parseCloudWorkspaceFileRelativePath(selection.request.relativePath)
          ?.filename ?? selection.title
      );
    if (sandboxRoot?.kind === 'attachments') {
      return attachmentPath?.filename ?? selection.title;
    }
    if (sandboxRoot?.kind === 'sandbox') {
      return (
        deliverableLocator?.filename ??
        (selection.request.relativePath || selection.title)
      );
    }
    return undefined;
  }, [
    attachmentPath?.filename,
    deliverableLocator?.filename,
    sandboxRoot?.kind,
    selection,
  ]);
  const idPathFileName =
    sandboxRoot?.kind === 'attachments' ||
    sandboxRoot?.kind === 'workspace-files'
      ? documentDisplayName
      : undefined;
  const renderFileName = useCallback(
    (): JSX.Element => (
      <span className="min-w-0 truncate fg-secondary" title={idPathFileName}>
        {idPathFileName}
      </span>
    ),
    [idPathFileName],
  );
  const documentHostEnabled =
    sandboxRoot?.kind === 'workspace-files' ||
    ((sandboxRoot?.kind === 'sandbox' || sandboxRoot?.kind === 'attachments') &&
      sandboxRoot.chatId !== null);
  const [savedCopyShownFor, setSavedCopyShownFor] = useState<string | null>(
    null,
  );
  const savedCopyChatsRef = useRef(savedCopyChats);
  const documentClientRef = useRef(client);
  const webCoreRef = useRef(webCore);
  useLayoutEffect(() => {
    savedCopyChatsRef.current = savedCopyChats;
    documentClientRef.current = client;
    webCoreRef.current = webCore;
  }, [savedCopyChats, client, webCore]);
  const resolveDocument = useCallback(
    async (
      request: Parameters<typeof resolveCloudDocumentBytes>[0],
      signal: AbortSignal,
    ) => {
      const requestKey = `${request.fileRootLocalId ?? ''}\u0000${request.relativePath}`;
      if (!signal.aborted) setSavedCopyShownFor(null);
      const chats = savedCopyChatsRef.current;
      const currentRequest = await resolveCloudSandboxFileRequest(
        documentClientRef.current,
        request,
      );
      return resolveCloudDocumentBytes(currentRequest, signal, undefined, {
        ...(chats === undefined ? {} : { savedCopyChats: chats }),
        webCore: webCoreRef.current,
        onSavedCopy: (): void => {
          if (!signal.aborted) setSavedCopyShownFor(requestKey);
        },
      });
    },
    [],
  );
  const renderRichDocument = useCallback(
    ({
      bytes,
      displayName,
      onRenderFailure,
      onDefect,
      renderKind,
    }: FileRichDocumentSlot): JSX.Element | null => {
      if (renderKind === 'docx') {
        return (
          <DynamicDocxPreview
            createWorker={createOfficeWorker}
            bytes={bytes}
            fileName={displayName}
            onRenderFailure={onRenderFailure}
          />
        );
      }
      if (renderKind === 'xlsx') {
        return (
          <DynamicXlsxPreview
            createWorker={createOfficeWorker}
            bytes={bytes}
            fileName={displayName}
            onRenderFailure={onRenderFailure}
          />
        );
      }
      if (renderKind === 'pptx') {
        return (
          <DynamicPptxPreview
            createWorker={createOfficeWorker}
            bytes={bytes}
            fileName={displayName}
            onRenderFailure={onRenderFailure}
          />
        );
      }
      if (renderKind === 'archive') {
        return (
          <DynamicArchivePreview
            createWorker={createBinaryPreviewWorker}
            bytes={bytes}
            fileName={displayName}
            onRenderFailure={onRenderFailure}
            onDefect={onDefect}
          />
        );
      }
      if (renderKind === 'sqlite') {
        return (
          <DynamicSqlitePreview
            createWorker={createBinaryPreviewWorker}
            bytes={bytes}
            onRenderFailure={onRenderFailure}
            onDefect={onDefect}
          />
        );
      }
      if (renderKind !== 'pdf') return null;
      return (
        <DynamicPdfPreview
          bytes={bytes}
          fileName={displayName}
          onRenderFailure={onRenderFailure}
          resolveAssets={resolveWebPdfPreviewAssets}
        />
      );
    },
    [],
  );

  const hasAuthoritativeMediaType =
    sandboxRoot?.kind === 'attachments' ||
    sandboxRoot?.kind === 'workspace-files';
  const imageMediaType =
    selection.kind !== 'file'
      ? undefined
      : hasAuthoritativeMediaType
        ? selection.mediaType !== undefined &&
          isSavedPreviewImageType(selection.mediaType)
          ? selection.mediaType
          : undefined
        : PREVIEW_IMAGE_MIME_TYPES[
            fileExtension(selection.request.relativePath)
          ];
  const renderImageDocument = useCallback(
    ({ bytes, displayName, onRenderFailure }: FileRichDocumentSlot) => (
      <SavedImagePreview
        bytes={bytes}
        mediaType={imageMediaType ?? ''}
        fileName={displayName}
        onRenderFailure={onRenderFailure}
      />
    ),
    [imageMediaType],
  );
  const downloadFor = (): RemoteControlFileDownload | null => {
    if (selection.kind !== 'file' || sandboxRoot === null) return null;
    if (deliverableLocator !== null) {
      return {
        key: `deliverable:${deliverableLocator.chatId}:${deliverableLocator.deliverableId}`,
        run: async () => {
          downloadCloudDeliverable({
            chatId: deliverableLocator.chatId,
            deliverableId: deliverableLocator.deliverableId,
          });
        },
      };
    }
    if (sandboxRoot.kind === 'workspace-files') {
      const file = parseCloudWorkspaceFileRelativePath(
        selection.request.relativePath,
      );
      if (file === null) return null;
      return {
        key: `workspace-file:${file.versionId}`,
        run: async () => {
          try {
            await downloadCloudWorkspaceFileVersion({
              workspaceId: selection.request.projectId,
              fileId: file.fileId,
              versionId: file.versionId,
              filename: file.filename,
              webCore,
            });
            return { status: 'saved' };
          } catch (error) {
            if (
              error instanceof CloudWorkspaceFileRequestError &&
              (error.status === 404 || error.status === 410)
            )
              reportCloudWorkspaceFileUnavailable(
                selection.request.projectId,
                file.fileId,
              );
            return {
              status: 'failed',
              message:
                error instanceof Error
                  ? error.message
                  : 'Workspace file request failed.',
            };
          }
        },
      };
    }
    if (sandboxRoot.chatId === null) return null;
    const chatId = sandboxRoot.chatId;
    if (sandboxRoot.kind === 'sandbox') {
      return {
        key: `sandbox:${chatId}:${selection.request.relativePath}`,
        run: async () => {
          const request = await resolveCloudSandboxFileRequest(
            client,
            selection.request,
          );
          return downloadCloudSandboxFile(cloudSandboxDownloadTarget(request));
        },
      };
    }
    if (sandboxRoot.kind === 'attachments' && attachmentPath !== null) {
      return {
        key: `attachment:${chatId}:${attachmentPath.attachmentId}`,
        run: async () => {
          try {
            await downloadCloudAttachment({
              chatId,
              attachmentId: attachmentPath.attachmentId,
              filename: attachmentPath.filename,
              webCore,
            });
            return { status: 'saved' };
          } catch (error) {
            if (isAbort(error)) return { status: 'cancelled' };
            return {
              status: 'failed',
              ...(error instanceof Error && error.message.length > 0
                ? { message: error.message }
                : {}),
            };
          }
        },
      };
    }
    return null;
  };
  const download = downloadFor();
  const downloadButton = (testId: string): JSX.Element | undefined =>
    download === null ? undefined : (
      <RemoteControlFileDownloadButton
        key={`${download.key}:${testId}`}
        onDownload={download.run}
        testId={testId}
        {...(download.failureMessage === undefined
          ? {}
          : { failureMessage: download.failureMessage })}
      />
    );
  const headerDownload = useRemoteControlFileDownload(
    deliverableLocator === null ? download : null,
  );
  const sharedArtifactsHost = useSharedArtifactsHost();
  const selectedRequestKey =
    selection.kind === 'file'
      ? `${selection.request.fileRootLocalId ?? ''}\u0000${selection.request.relativePath}`
      : null;
  const savedCopyNotice =
    selectedRequestKey !== null && savedCopyShownFor === selectedRequestKey ? (
      <Surface variant="section" boundary="bottom" className="shrink-0">
        <div
          className="shrink-0 px-3 py-1.5 text-xs fg-secondary"
          role="status"
          data-testid="file-viewer-saved-copy-notice"
        >
          Showing a saved copy. It may differ from the working file.
        </div>
      </Surface>
    ) : null;
  const chromeActions =
    deliverableLocator === null ? null : (
      <>
        <span
          className="shrink-0 text-xs fg-secondary"
          title={SAVED_COPY_EXPLANATION}
        >
          Saved copy
        </span>
        {downloadButton('file-viewer-download')}
      </>
    );
  const headerDownloadActions: ActionMenuItem[] =
    download === null
      ? []
      : [
          {
            key: 'download',
            label: headerDownload.busy ? 'Downloading…' : 'Download',
            icon: <DownloadIcon />,
            testId: 'file-viewer-download',
            busy: headerDownload.busy,
            disabled: headerDownload.busy,
            onSelect: headerDownload.start,
          },
        ];
  const headerTrailingActions =
    selection.kind === 'file' &&
    (headerDownload.error !== null ||
      sharedArtifactsHost !== null ||
      headerDownloadActions.length > 0) ? (
      <>
        {headerDownload.error === null ? null : (
          <div className="min-w-0 max-w-66 px-1">
            <ErrorBanner
              errorSource="file-viewer-header-download-error"
              className=""
              error={headerDownload.error}
              testId="file-viewer-header-download-error"
            />
          </div>
        )}
        {sharedArtifactsHost === null ? null : (
          <ShareAsArtifactButton file={selection.request} />
        )}
        <FileViewerMoreMenu
          actions={headerDownloadActions}
          fileKey={selectedRequestKey ?? ''}
        />
      </>
    ) : undefined;
  const body =
    accessEnded !== undefined ? (
      <ErrorState
        space="panel"
        testId="file-access-ended"
        message={accessEnded}
      />
    ) : selection.kind === 'file' && deliverableLocator !== null ? (
      <RemoteControlSavedDeliverableViewer
        request={selection.request}
        reveal={selection.reveal}
        unsupportedFileAction={downloadButton(
          'file-viewer-download-unsupported',
        )}
        renderRichDocument={renderRichDocument}
      />
    ) : selection.kind === 'file' ? (
      <FindableFileViewer
        findScope={{
          key: selection.request.relativePath,
          ...(idPathFileName === undefined ? {} : { title: idPathFileName }),
        }}
        appName={appName}
        {...(idPathFileName === undefined
          ? {}
          : { renderPathBreadcrumb: renderFileName })}
        supportedDocumentKinds={[
          'pdf',
          'docx',
          'xlsx',
          'pptx',
          'video',
          'sqlite',
          'archive',
        ]}
        request={selection.request}
        revealLine={selection.reveal}
        {...(isFilesOnlyRootId(selection.request.fileRootLocalId)
          ? {}
          : { resolveImageSrc })}
        rawViewLabel={rawViewLabel}
        {...(hasAuthoritativeMediaType
          ? {
              requestRenderKind:
                imageMediaType !== undefined
                  ? ('image' as const)
                  : (fileRenderKindForMediaType(
                      selection.mediaType,
                      selection.request.relativePath,
                    ) ?? ('code' as const)),
            }
          : {})}
        {...(documentHostEnabled
          ? {
              resolveDocumentBytes: resolveDocument,
              renderRichDocument,
              ...(imageMediaType === undefined ? {} : { renderImageDocument }),
              documentDisplayName,
            }
          : {})}
        {...(sandboxRoot?.kind === 'sandbox'
          ? { previewByteBudget: CLOUD_SANDBOX_PREVIEW_BYTE_BUDGET }
          : {})}
        trailingHeaderActions={headerTrailingActions}
        unsupportedFileAction={downloadButton(
          'file-viewer-download-unsupported',
        )}
        renderEditor={
          sandboxRoot?.kind === 'sandbox' && deliverableLocator === null
            ? renderRemoteControlTextareaEditor
            : undefined
        }
      />
    ) : (
      <DiffViewer request={selection.request} />
    );

  if (mobile) {
    return (
      <Surface
        as="section"
        variant="tinted-panel"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        data-testid="remote-control-code-viewer"
      >
        <Surface
          variant="section"
          boundary="bottom"
          extent="portal-touch-toolbar"
          padding="toolbar-tight"
          direction="row"
          gap="inline"
          className="shrink-0 items-center"
        >
          <span
            className="relative inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center"
            data-testid="remote-control-code-viewer-back"
          >
            <Button
              variant="ghost"
              onClick={onClose}
              aria-label="Close file viewer"
            >
              <span aria-hidden="true">←</span>
              <span>Chat</span>
            </Button>
          </span>
          <span
            className="min-w-0 flex-1 truncate text-s font-medium fg-primary/80"
            title={selection.title}
          >
            {selection.title}
          </span>
          {chromeActions}
        </Surface>
        {savedCopyNotice}
        {body}
      </Surface>
    );
  }

  return (
    <Surface
      as="section"
      variant="tinted-panel"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="remote-control-code-viewer"
    >
      <Surface
        variant="section"
        boundary="bottom"
        extent="portal-toolbar"
        padding="toolbar-compact"
        direction="row"
        gap="inline"
        className="shrink-0 items-center"
      >
        <Button
          variant="ghost"
          size="compact"
          onClick={onClose}
          data-testid="remote-control-code-viewer-back"
        >
          ← Back to chat
        </Button>
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium fg-primary/80"
          title={selection.title}
        >
          {selection.title}
        </span>
        {chromeActions}
      </Surface>
      {savedCopyNotice}
      {body}
    </Surface>
  );
}
