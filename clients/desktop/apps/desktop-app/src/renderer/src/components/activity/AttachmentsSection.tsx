import { useCallback, useEffect, useMemo, type JSX } from 'react';
import type { WorkspaceAttachmentItem } from '@canopy/desktop-shared/types';
import {
  AttachmentsSectionBody,
  attachmentsSectionTestIds,
  useAttachmentFileDrag,
  type AttachmentListRow,
  type AttachmentsSource,
} from '@canopy/ui-app/attachments';
import {
  useDesktopFilesGuestGate,
  type DesktopFilesGuestGate,
} from '@/hooks/useDesktopFilesGuestGate';
import { HeaderActionButton } from '@canopy/ui-shared/components';
import { formatByteSize } from '@canopy/ui-shared/lib';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';
import {
  OPEN_EXTERNAL_FILE_FAILED,
  REVEAL_FILE_FAILED,
} from '@/lib/file-reveal';
import { AttachmentIcon as CentralAttachmentIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useDesktopMediaViewer } from '@/components/shared/useDesktopMediaViewer';
import {
  PanelSection,
  type CollapsedIconColor,
  useActivitySectionChrome,
} from '@/components/shared/panel-section';
import {
  ATTACHMENT_IMPORT_ERROR_MESSAGE,
  createClipboardAttachments,
} from '@/lib/chatAttachments';
import { PREVIEWABLE_IMAGE_FILENAME, VIDEO_FILENAME } from '@/lib/file-type';
import { refusalText } from '@/lib/inline-app-error';
import { raiseActivityFailure } from '@/stores/actionFailureStore';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { webCoreLocalId } from '@/lib/chat-authority';
import type { ActivitySectionRenderProps } from './activity-sections';
import {
  CloudAttachmentsSection,
  useCloudAttachmentsHeaderChrome,
} from './CloudAttachmentsSection';
import {
  dispatchWorkspaceItemMention,
  PlusIcon,
} from './workspace-items-shared';

const EMPTY_ATTACHMENTS: readonly WorkspaceAttachmentItem[] = [];

const OPENS_IN_DEFAULT_APP =
  /\.(pdf|txt|md|markdown|rtf|csv|tsv|json|ya?ml|xml|log|docx?|xlsx?|pptx?|odt|ods|odp|pages|numbers|key|epub|mp3|m4a|wav|aiff?|flac|ogg|opus|aac|heic|heif|tiff?|psd|ai|eps|sketch|fig|zip)$/i;

function attachmentKind(filename: string): 'image' | 'video' | 'file' {
  if (PREVIEWABLE_IMAGE_FILENAME.test(filename)) return 'image';
  if (VIDEO_FILENAME.test(filename)) return 'video';
  return 'file';
}

function opensOnClick(filename: string): boolean {
  return (
    attachmentKind(filename) !== 'file' || OPENS_IN_DEFAULT_APP.test(filename)
  );
}

const TEST_IDS = attachmentsSectionTestIds('workspace-attachments', {
  row: 'workspace-attachments-item',
  empty: 'workspace-attachments-empty-dropzone',
});

// eslint-disable-next-line react-refresh/only-export-components
export function useAttachmentsHeaderChrome(props: ActivitySectionRenderProps): {
  hasContent: boolean;
  subtitle: string | undefined;
  collapsedIconColor: CollapsedIconColor;
} {
  const local = useLocalAttachmentsHeaderChrome(props);
  const cloud = useCloudAttachmentsHeaderChrome(props);
  return webCoreLocalId(props.worktreeId) === null ? local : cloud;
}

function useLocalAttachmentsHeaderChrome({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): {
  hasContent: boolean;
  subtitle: string | undefined;
  collapsedIconColor: CollapsedIconColor;
} {
  const count = useWorkspaceItemsStore(
    (state) => state.attachments[`${projectId}/${worktreeId}`]?.length ?? 0,
  );
  return {
    hasContent: count > 0,
    subtitle: count > 0 ? `${count} file${count !== 1 ? 's' : ''}` : undefined,
    collapsedIconColor: count > 0 ? 'amber' : 'muted',
  };
}

export function AttachmentsSection(
  props: ActivitySectionRenderProps,
): JSX.Element {
  return webCoreLocalId(props.worktreeId) === null ? (
    <LocalAttachmentsSection {...props} />
  ) : (
    <CloudAttachmentsSection {...props} />
  );
}

function LocalAttachmentsSection({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): JSX.Element {
  const gate = useDesktopFilesGuestGate(`${projectId}/${worktreeId}`, {
    requireAccount: false,
  });
  return (
    <AuthenticatedAttachmentsSection
      projectId={projectId}
      worktreeId={worktreeId}
      gate={gate}
    />
  );
}

function AuthenticatedAttachmentsSection({
  projectId,
  worktreeId,
  gate,
}: ActivitySectionRenderProps & {
  readonly gate: DesktopFilesGuestGate;
}): JSX.Element {
  const readOnly = useWorkspaceIsReadOnly();
  const key = `${projectId}/${worktreeId}`;
  const frameless = useActivitySectionChrome() === 'frameless';
  const attachments = useWorkspaceItemsStore(
    (s) => s.attachments[key] ?? EMPTY_ATTACHMENTS,
  );
  const count = attachments.length;
  const headerChrome = {
    subtitle: count > 0 ? `${count} file${count !== 1 ? 's' : ''}` : undefined,
    collapsedIconColor: count > 0 ? ('amber' as const) : ('muted' as const),
  };
  const mediaViewer = useDesktopMediaViewer(
    { projectId, worktreeId },
    { canOpenExternal: !readOnly },
  );
  const openMediaViewer = mediaViewer.open;
  useEffect(() => {
    void useWorkspaceItemsStore
      .getState()
      .loadAttachments(projectId, worktreeId, gate.captureAccess());
  }, [projectId, worktreeId, gate]);

  const reportAttachmentImportFailure = useCallback((): void => {
    raiseActivityFailure(
      { projectId, worktreeId },
      {
        source: 'activity-attachment-import',
        message: ATTACHMENT_IMPORT_ERROR_MESSAGE,
      },
    );
  }, [projectId, worktreeId]);

  const handleImport = useCallback((): void => {
    if (gate.interceptAttachment() || readOnly) return;
    const isCurrent = gate.captureAccess();
    void useWorkspaceItemsStore
      .getState()
      .importAttachments(
        {
          projectId,
          worktreeId,
          filePaths: [],
        },
        isCurrent,
      )
      .catch((): void => {
        if (isCurrent()) reportAttachmentImportFailure();
      });
  }, [gate, readOnly, projectId, reportAttachmentImportFailure, worktreeId]);

  const importFiles = useCallback(
    (files: readonly File[]): void => {
      if (gate.interceptAttachment() || readOnly) return;
      const isCurrent = gate.captureAccess();
      if (files.length === 0) return;

      const filePaths: string[] = [];
      const blobFiles: File[] = [];
      for (const file of files) {
        let filePath = '';
        try {
          filePath = window.api.getPathForFile(file);
        } catch {}
        if (filePath) {
          filePaths.push(filePath);
        } else {
          blobFiles.push(file);
        }
      }

      const importDroppedFiles = (
        clipboardItems: Awaited<ReturnType<typeof createClipboardAttachments>>,
      ): Promise<WorkspaceAttachmentItem[]> => {
        if (!isCurrent()) return Promise.resolve([]);
        return useWorkspaceItemsStore.getState().importAttachments(
          {
            projectId,
            worktreeId,
            filePaths,
            ...(clipboardItems.length > 0 ? { clipboardItems } : {}),
          },
          isCurrent,
        );
      };

      if (blobFiles.length === 0) {
        void importDroppedFiles([]).catch((): void => {
          if (isCurrent()) reportAttachmentImportFailure();
        });
        return;
      }
      void createClipboardAttachments(blobFiles, 'dropped-file')
        .then(importDroppedFiles)
        .catch((): void => {
          if (isCurrent()) reportAttachmentImportFailure();
        });
    },
    [gate, readOnly, projectId, reportAttachmentImportFailure, worktreeId],
  );

  const cardDrag = useAttachmentFileDrag({
    enabled: !readOnly,
    onFiles: importFiles,
  });

  const source = useMemo((): AttachmentsSource => {
    const byFilename = new Map(
      attachments.map((attachment) => [attachment.absolutePath, attachment]),
    );
    const pathOf = (row: AttachmentListRow): string | undefined =>
      byFilename.get(row.id)?.absolutePath;
    const media = attachments.filter((attachment) =>
      readOnly
        ? attachmentKind(attachment.filename) === 'image'
        : attachmentKind(attachment.filename) !== 'file',
    );
    return {
      scopeKey: key,
      load: {
        kind: 'ready',
        rows: attachments.map((attachment): AttachmentListRow => ({
          id: attachment.absolutePath,
          filename: attachment.filename,
          sizeBytes: attachment.sizeBytes,
        })),
      },
      detail: (row): string | undefined => {
        const attachment = byFilename.get(row.id);
        if (attachment === undefined) return undefined;
        const size = formatByteSize(attachment.sizeBytes);
        const created = new Date(attachment.createdAt);
        if (Number.isNaN(created.getTime())) return size;
        const date = created.toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
          ...(created.getFullYear() === new Date().getFullYear()
            ? {}
            : { year: 'numeric' }),
        });
        return `${size} · ${date}`;
      },
      open: {
        canOpen: (row): boolean =>
          byFilename.has(row.id) &&
          (readOnly
            ? attachmentKind(row.filename) === 'image'
            : opensOnClick(row.filename)),
        run: (row): void | Promise<void> => {
          const attachment = byFilename.get(row.id);
          if (attachment === undefined) return undefined;
          if (attachmentKind(attachment.filename) === 'file') {
            return window.api
              .openExternalFile({ absolutePath: attachment.absolutePath })
              .catch((error: unknown): never => {
                reportClientAppError(error);
                throw error;
              });
          }
          openMediaViewer(
            media.map((item) => ({
              absolutePath: item.absolutePath,
              name: item.filename,
              kind:
                attachmentKind(item.filename) === 'video' ? 'video' : 'image',
            })),
            media.findIndex((item) => item.filename === attachment.filename),
          );
          return undefined;
        },
        failureMessage: OPEN_EXTERNAL_FILE_FAILED,
      },
      ...(readOnly
        ? { emptyMessage: 'No attachments' }
        : {
            add: { kind: 'import', importFiles, pick: handleImport },
            mention: (row: AttachmentListRow): void => {
              const absolutePath = pathOf(row);
              if (absolutePath === undefined) return;
              dispatchWorkspaceItemMention({
                displayPath: absolutePath,
                absolutePath,
                repoName: 'Attachments',
                kind: 'attachment',
              });
            },
            reveal: {
              label: pt(uiText.fileManager.showItem),
              run: (row: AttachmentListRow): void | Promise<void> => {
                const absolutePath = pathOf(row);
                if (absolutePath === undefined) return undefined;
                return window.api
                  .showInFinder({
                    absolutePath,
                    projectId,
                    worktreeId,
                  })
                  .catch((error: unknown): never => {
                    reportClientAppError(error);
                    throw error;
                  });
              },
              failureMessage: REVEAL_FILE_FAILED,
            },
            remove: (row: AttachmentListRow): Promise<void> =>
              useWorkspaceItemsStore
                .getState()
                .deleteAttachment(
                  projectId,
                  worktreeId,
                  row.filename,
                  row.id,
                  gate.captureAccess(),
                ),
            removeRefusal: (error: unknown): string | undefined =>
              refusalText(reportClientAppError(error)?.error),
          }),
    };
  }, [
    attachments,
    gate,
    handleImport,
    importFiles,
    key,
    openMediaViewer,
    projectId,
    readOnly,
    worktreeId,
  ]);

  return (
    <PanelSection
      icon={<CentralAttachmentIcon size="sm" />}
      title="Attachments"
      subtitle={headerChrome.subtitle}
      collapsedIconColor={headerChrome.collapsedIconColor}
      hasExpandableContent={attachments.length > 0}
      actionOnlyCard={!readOnly}
      {...(readOnly
        ? {}
        : {
            actionOnlyLabel: 'Add attachments',
            actionOnlyCardProps: cardDrag.handlers,
          })}
      headerAction={
        readOnly ? undefined : (
          <HeaderActionButton
            iconOnly
            onClick={handleImport}
            aria-label="Add attachments"
            data-testid="workspace-attachments-import"
          >
            <PlusIcon />
          </HeaderActionButton>
        )
      }
      framelessBody="flex"
    >
      <AttachmentsSectionBody
        source={source}
        testIds={TEST_IDS}
        fill={frameless}
      />
      {mediaViewer.viewer}
    </PanelSection>
  );
}
