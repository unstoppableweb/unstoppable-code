'use client';

import {
  ShareAsArtifactButton,
  useSharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import { createOfficeWorker } from './office/office-worker-factory';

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
import { SAVED_COPY_EXPLANATION } from './remote-control-files-status';
import {
  SavedImagePreview,
  isSavedPreviewImageType,
} from './saved-image-preview';
import { useCanopyClient } from '@canopy/app-state';
import { useBrandOptional } from '@/components/brand-provider';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import type { RemoteControlCodeViewerSelection } from '@canopy/protocol/remote-control/shell';
import {
  classifyCloudFileRootId,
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
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { DownloadIcon } from '@canopy/ui-shared/icons/AppIcons';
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

/**
 * Byte window the cloud *sandbox* `file.read` bridge serves per request
 * (`cloud-canopy-client.ts` pins `limit=1048576`). The viewer's truncation
 * banner is formatted from this so it states the real cap instead of desktop's
 * 5 MB.
 *
 * Applied only to sandbox roots. This panel is not cloud-only: the composite
 * client routes `file.read` by id namespace, so a non-`cloud:` root is served
 * by the desktop-relay leg, which clips at `MAX_TEXT_BYTES_FULL` (5 MiB).
 * Claiming 1 MB there would understate what is actually on screen.
 */
const CLOUD_SANDBOX_PREVIEW_BYTE_BUDGET = 1024 * 1024;

// `SavedImagePreview` renders SVG from an opaque data URL, never a Blob URL.
const PREVIEW_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

/**
 * Web adapter for the shared `@canopy/ui-app` file/diff viewers (CAN-746),
 * mirroring `remote-control-shared-chat-panel.tsx`. Rendered inside the portal page's
 * `CanopyClientProvider`, so the shared `useFileViewerStore` resolves the
 * portal-scoped `HttpCanopyClient` and routes reads through the bridged
 * `file.read` / `diff.read` queries.
 *
 * Cloud sandbox roots receive a minimal browser textarea editor, except durable
 * deliverable locators which stay read-only; remote roots remain read-only. `DiffViewer` is read-only on every host.
 */

export interface RemoteControlCodeViewerPanelProps {
  readonly selection: RemoteControlCodeViewerSelection;
  readonly onClose: () => void;
  /**
   * Mobile full-screen treatment (CAN-1205). When true the header gets a taller
   * bar and a ≥44px touch-target close button so the viewer — which fills the
   * whole shell over the chat on mobile — has a clearly tappable exit. Omitted
   * (default `false`) keeps the desktop header byte-identical.
   */
  readonly mobile?: boolean;
  /** Chats whose durable deliverables can stand in for a sleeping sandbox. */
  readonly savedCopyChats?: readonly DeliverableTreeChat[];
  /**
   * Raw-view vocabulary for the selected workspace (CAN-5004), from
   * `remoteControlRawViewLabel`. The shared viewer still shows Source for a file it
   * cannot edit.
   */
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
    // A native textarea exposes CRLF as LF. Resolve offsets in its actual
    // value so Unicode and complete line terminators select correctly there.
    const range = resolveFileLineRange(editor.value, { line, lineEnd });
    // Someone typing keeps their caret; the range is only scrolled into view.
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
    // Paint a line highlight independently of the native selection, which
    // belongs to the person typing. A local background scrolls with the text.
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

/**
 * One cloud file's download, computed per render: `key` names the file it
 * saves, so state kept for one file never shows on another.
 */
interface RemoteControlFileDownload {
  readonly key: string;
  readonly run: () => Promise<RemoteControlFileDownloadResult>;
  readonly failureMessage?: string;
}

const DOWNLOAD_FAILED = 'Download failed. Try again.';

/** The error a settled download shows, by the button's rules. */
function downloadResultError(
  result: RemoteControlFileDownloadResult,
  failureMessage: string,
): string | null {
  // A cancelled download is not a failure: writing error copy for it would
  // leave stale text on screen after the user navigated away.
  return result?.status === 'failed'
    ? (result.message ?? failureMessage)
    : null;
}

/**
 * The header ⋯'s Download (CAN-8480). The panel isn't remounted per file the
 * way the keyed button is, so busy and error are kept with the key they
 * belong to, and a download still running when the file changes is left to
 * finish with its result dropped, as the keyed button's unmount does.
 */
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
  // Reset during render: another file's busy or error never shows here.
  if (state !== null && state.key !== key) setState(null);
  // `run` is a new closure every render; `start` calls the current one.
  const downloadRef = useRef(download);
  useLayoutEffect(() => {
    downloadRef.current = download;
  });
  // Bumped when the file changes and on unmount, so a late result from an
  // older file is dropped.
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

/**
 * Header/unsupported-file Download control for a cloud sandbox file.
 *
 * Deliberately derived from `request.fileRootLocalId` rather than the viewer
 * session: image tabs never issue a `file.read`, so a session-derived control
 * would be missing on exactly the binaries that most need a download. A
 * separator-less legacy root classifies with a null `chatId` and gets no
 * button — there is no chat to address the request to.
 */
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
  // The `key` at the call site remounts this control per file, so a superseded
  // request's instance is already gone by the time it settles. This flag makes
  // that explicit rather than relying on setState-after-unmount being a no-op.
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

/**
 * The Code-tab center-content viewer. Renders the shared read-only
 * `FileViewer` / `DiffViewer` for the active selection beneath a header whose
 * "Back to chat" control clears the selection and restores the chat view.
 */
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
      ? classifyCloudFileRootId(selection.request.fileRootLocalId ?? '')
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
    // A sandbox file's header shows its path, so its failures name the path.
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
  // An attachment's or a project file's path leads with its ids, so its
  // header names the file instead (CAN-6825).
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
  // A separator-less legacy root classifies with a null `chatId`; there is no
  // chat to address a byte fetch to, so such roots keep the plain `file.read`
  // fallback instead of a document branch that can only fail.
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
      if (renderKind !== 'pdf') return null; // Images use renderImageDocument.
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
  // One descriptor per render, from the same four roots; the body's
  // unsupported-file button, the saved copy's button and the header ⋯ all
  // download through it.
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
            // Match the sandbox leg: cancellation is not a failure, and a
            // server-authored reason (billing copy, expiry) beats the
            // generic retry copy.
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
      // Keyed by the file it downloads: without this, React keeps one
      // instance's busy/error state across a selection change, so a new file
      // inherits the previous file's error or stays stuck disabled.
      <RemoteControlFileDownloadButton
        key={`${download.key}:${testId}`}
        onDownload={download.run}
        testId={testId}
        {...(download.failureMessage === undefined
          ? {}
          : { failureMessage: download.failureMessage })}
      />
    );
  // The saved deliverable viewer has no FileViewer header, so no ⋯ there.
  const headerDownload = useRemoteControlFileDownload(
    deliverableLocator === null ? download : null,
  );
  // Share as artifact (CAN-8018): the shared control's capability gate
  // decides. Creation is desktop-only; `/chat` mounts a view-only host port
  // while `canopy-shared-artifacts` is on, so the control renders disabled
  // with its reason, and with the flag off nothing is added to the header.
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
  // The panel names the file exactly once, in its own chrome row. A saved copy
  // puts its badge and Download there too, so they are present in every body
  // state — loading, ready, unsupported, and failed metadata alike.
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
  // Content headers end [Share] [⋯] after the view controls (CAN-8480). The
  // ⋯ holds Download, offered only for cloud files: a paired desktop's file
  // shows Share alone. A failed download shows inline ahead of them, never
  // in the menu. Undefined when nothing fills it, so the header row isn't
  // forced open by an empty fragment.
  const headerDownloadActions: ActionMenuItem[] =
    download === null
      ? []
      : [
          {
            key: 'download',
            label: headerDownload.busy ? 'Downloading…' : 'Download',
            icon: <DownloadIcon />,
            // Shared with the saved-copy button, which never mounts beside
            // this row: a saved deliverable gets a null descriptor.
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
    selection.kind === 'file' && deliverableLocator !== null ? (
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
        supportedDocumentKinds={['pdf', 'docx', 'xlsx', 'pptx', 'video']}
        request={selection.request}
        revealLine={selection.reveal}
        resolveImageSrc={resolveImageSrc}
        rawViewLabel={rawViewLabel}
        {...(hasAuthoritativeMediaType
          ? {
              // The attachment MIME type is authoritative in both directions:
              // it forces rich dispatch for extensionless names AND suppresses
              // it for a file whose name merely ends in `.pdf`/`.docx`/`.xlsx`/`.pptx`,
              // which extension dispatch alone would feed to a rich renderer.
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
          {/* The 44px tap container keeps the CAN-1205 touch target: the
              Button's own box is 32px, and its coarse-pointer hit area
              (which reaches 44px) is a pseudo-element no box measures. */}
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
