'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  type UIEventHandler,
} from 'react';
import {
  AppErrorClassSchema,
  AppErrorErrnoSchema,
  createAppError,
} from '@canopy/protocol/app-errors';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import {
  fileViewerKey,
  useFileViewerStore,
  type FileOverlapComparison,
  type FileChangeSource,
  type FileSaveConflict,
  type FileViewerSession,
  type FileViewMode,
} from '@canopy/app-state';
import {
  LoadingRegion,
  Button,
  Stack,
  ConfirmDialog,
  ErrorState,
  Notice,
  NoticeButton,
  SegmentedControl,
  type MermaidSaveDestination,
  StatusLabel,
  Surface,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import type { FileLinkLineLocation } from '@canopy/ui-shared/lib/file-link-line-suffix';
import { isShortcutEvent } from '../../find/shortcut-target';
import { FileReadOnlyCode } from './FileReadOnlyCode';
import { FileOverlapNotice, firstUnresolvedPassage } from './FileOverlapNotice';
import {
  fileExtension,
  isNotebookPath,
  resolveFileRenderKind,
  isRichDocumentRenderKind,
  type FileRenderKind,
  type RichDocumentRenderKind,
} from './file-kind';
import { FileHtmlPreview, type FileHtmlPreviewProps } from './FileHtmlPreview';
import { FileMarkdownPreview } from './FileMarkdownPreview';
import { FileCsvPreview } from './FileCsvPreview';
import { FileRenderedRegion } from './FileRenderedRegion';
import {
  FileNotebookPreview,
  notebookParseFailureNotice,
} from './FileNotebookPreview';
import { parseNotebookCached } from './notebook/parse-notebook';
import {
  FilePreviewSearch,
  type PreviewSearchControlled,
  type PreviewSearchPresentation,
  type PreviewSearchState,
} from './FilePreviewSearch';

export type FileLineReveal = FileLinkLineLocation & {
  readonly revision?: number;
};

export interface FileEditorSlot {
  readonly value: string;
  readonly language?: string;
  readonly filePath: string;
  readonly dirty: boolean;
  readonly onChange: (next: string) => void;
  readonly onSave: () => void;
  readonly reveal?: FileLineReveal;
  readonly revealReady?: boolean;
}

export interface FileContentScrollBinding {
  readonly ref: (node: HTMLElement | null) => void;
  readonly onScroll: UIEventHandler<HTMLElement>;
  readonly onContentLoaded?: () => void;
}

export type FileDocumentBytesResult =
  | { readonly status: 'ready'; readonly bytes: ArrayBuffer }
  | { readonly status: 'too-large'; readonly maxBytes: number }
  | { readonly status: 'failed'; readonly message?: string };

export type FileDocumentRenderFailure =
  | 'password-protected'
  | 'corrupt'
  | 'parse-failed'
  | 'worker-defect';

export interface FileRichDocumentSlot {
  readonly bytes: ArrayBuffer;
  readonly request: RemoteControlFileReadPayload;
  readonly displayName: string;
  readonly renderKind: RichDocumentRenderKind | 'image';
  readonly onRenderFailure: (
    failure: FileDocumentRenderFailure,
    error?: unknown,
  ) => void;
  readonly onDefect: (error: unknown) => void;
}

export interface FileViewerProps {
  readonly active?: boolean;
  readonly alternateContent?: ReactNode;
  readonly request: RemoteControlFileReadPayload;
  readonly requestRenderKind?: FileRenderKind;
  readonly renderEditor?: (slot: FileEditorSlot) => ReactNode;
  readonly onOpenRelativePath?: (path: string) => void;
  readonly diagramSaveDestination?: MermaidSaveDestination;
  readonly resolveAssetSrc?: (
    src: string,
  ) => string | Promise<string | null> | null;
  readonly resolveHtmlAsset?: FileHtmlPreviewProps['resolveHtmlAsset'];
  readonly resolveImageSrc?: (
    request: RemoteControlFileReadPayload,
  ) => Promise<string | null>;
  readonly resolveDocumentBytes?: (
    request: RemoteControlFileReadPayload,
    signal: AbortSignal,
  ) => Promise<FileDocumentBytesResult>;
  readonly resolveVideoSrc?: (
    request: RemoteControlFileReadPayload,
  ) => string | null;
  readonly renderRichDocument?: (slot: FileRichDocumentSlot) => ReactNode;
  readonly supportedDocumentKinds?: readonly RichDocumentRenderKind[];
  readonly renderImageDocument?: (slot: FileRichDocumentSlot) => ReactNode;
  readonly documentDisplayName?: string;
  readonly documentRecoveryHint?: string;
  readonly imageRetryGeneration?: number;
  readonly documentRetryGeneration?: number;
  readonly viewMode?: FileViewMode;
  readonly searchShortcutActive?: boolean;
  readonly previewSearchControl?: {
    operation: 'open' | 'close';
    revision: number;
  };
  readonly onPreviewSearchControlApplied?: (revision: number) => void;
  readonly onPreviewSearchStateChange?: (state: PreviewSearchState) => void;
  readonly previewSearchPresentation?: PreviewSearchPresentation;
  readonly previewSearchControlled?: PreviewSearchControlled;
  readonly onPreviewSearchRequest?: (operation: 'open' | 'close') => void;
  readonly onViewModeChange?: (mode: FileViewMode) => void;
  readonly headerActions?: ReactNode;
  readonly renderPathBreadcrumb?: (path: string) => ReactNode;
  readonly trailingHeaderActions?: ReactNode;
  readonly unsupportedFileAction?: ReactNode;
  readonly unsupportedFileActionGap?: 'item';
  readonly previewByteBudget?: number;
  readonly deferMissing?: boolean;
  readonly contentScrollBinding?: FileContentScrollBinding;
  readonly revealLine?: FileLineReveal;
  readonly rawViewLabel?: 'source' | 'edit';
  readonly appName?: string;
  readonly onAskToKeepEdits?: (prompt: string) => void;
}

type RawViewLabelText = 'Edit' | 'Source';

function resolveRawViewLabel(
  rawViewLabel: FileViewerProps['rawViewLabel'],
  editable: boolean,
): RawViewLabelText {
  return rawViewLabel === 'edit' && editable ? 'Edit' : 'Source';
}

interface FileStatusActionsProps {
  readonly session: FileViewerSession;
  readonly editable: boolean;
  readonly savedContentNotice?: boolean;
  readonly focusFallbackRef: RefObject<HTMLDivElement | null>;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
}

function discardConfirmIdentity(session: FileViewerSession): string {
  return JSON.stringify([session.key, session.generation ?? 0]);
}

function keyFromHeaderDom(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent.composedPath().includes(event.currentTarget);
}

function fileDisplayName(relativePath: string): string {
  const name = relativePath.split(/[\\/]/).pop();
  return name ? name : relativePath;
}

function fileStatusActionsVisible(
  session: FileViewerSession,
  editable: boolean,
  savedContentNotice = false,
): boolean {
  return (
    session.status === 'saving' ||
    session.status === 'error' ||
    (session.dirty && (editable || savedContentNotice))
  );
}

function FileStatusActions({
  session,
  editable,
  savedContentNotice = false,
  focusFallbackRef,
  onDiscard,
  onSave,
}: FileStatusActionsProps): JSX.Element {
  const [confirmingDiscard, setConfirmingDiscard] = useState<string | null>(
    null,
  );
  const identity = discardConfirmIdentity(session);
  const confirmOpen =
    confirmingDiscard === identity && editable && session.dirty;
  useEffect(() => {
    if (confirmingDiscard !== null && !confirmOpen) setConfirmingDiscard(null);
  }, [confirmingDiscard, confirmOpen]);
  const stale = session.baselineStale === true;

  const acceptDiscard = (): void => {
    const ready = confirmOpen && session.status !== 'saving';
    setConfirmingDiscard(null);
    if (!ready) return;
    focusFallbackRef.current?.focus();
    onDiscard();
  };

  if (!fileStatusActionsVisible(session, editable, savedContentNotice))
    return <></>;
  const statusText =
    session.status === 'saving'
      ? 'Saving…'
      : session.status === 'error'
        ? (session.error ?? 'Save failed')
        : null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {savedContentNotice && session.dirty && (
        <span
          className="shrink-0 whitespace-nowrap fg-secondary"
          data-testid="file-diff-saved-content"
        >
          Diff shows saved content
        </span>
      )}
      {statusText && (
        <span
          role={session.status === 'error' ? 'alert' : undefined}
          className={`min-w-0 truncate ${
            session.status === 'error' ? '' : 'fg-secondary'
          }`}
          title={statusText}
        >
          {session.status === 'error' ? (
            <StatusLabel>{statusText}</StatusLabel>
          ) : (
            statusText
          )}
        </span>
      )}
      {editable && session.dirty && (
        <>
          <Button
            variant="ghost"
            size="compact"
            disabled={session.status === 'saving'}
            onClick={(): void => setConfirmingDiscard(identity)}
            data-testid="file-discard"
          >
            {stale ? 'Discard my edits' : 'Discard'}
          </Button>
          <Button
            variant="primary"
            size="compact"
            disabled={session.status === 'saving'}
            onClick={onSave}
            data-testid="file-save"
          >
            Save
          </Button>
        </>
      )}
      {confirmOpen && (
        <ConfirmDialog
          title={
            <>
              Discard your edits to “
              <span className={REPLAY_MASK_CLASS}>
                {fileDisplayName(session.request.relativePath)}
              </span>
              ”?
            </>
          }
          message={
            stale
              ? 'Discarding loses the edits you haven’t saved and shows the latest version of the document.'
              : 'Discarding loses the edits you haven’t saved.'
          }
          confirmLabel="Discard edits"
          destructive
          confirmDisabled={session.status === 'saving'}
          onConfirm={acceptDiscard}
          onCancel={(): void => setConfirmingDiscard(null)}
          restoreFocusRef={focusFallbackRef}
          dataTestId="file-discard-confirm"
          confirmTestId="file-discard-confirm-accept"
          cancelTestId="file-discard-confirm-cancel"
        />
      )}
    </div>
  );
}

interface FileExternalChangeNoticeProps {
  readonly session: FileViewerSession;
  readonly focusFallbackRef: RefObject<HTMLDivElement | null>;
  readonly appName?: string;
}

function focusSaveOrHeader(
  focusFallbackRef: RefObject<HTMLDivElement | null>,
): void {
  const header = focusFallbackRef.current;
  const save = header?.querySelector<HTMLButtonElement>(
    '[data-testid="file-save"]',
  );
  (save && !save.disabled ? save : header)?.focus();
}

function FileExternalChangeNotice({
  session,
  focusFallbackRef,
  appName,
}: FileExternalChangeNoticeProps): JSX.Element | null {
  const reloadFromDisk = useFileViewerStore((state) => state.reloadFromDisk);
  const dismissExternalChange = useFileViewerStore(
    (state) => state.dismissExternalChange,
  );
  const noticeRef = useRef<HTMLDivElement>(null);
  const change = session.externalChange;
  if (!change || session.saveConflict || session.overlap) return null;

  const moveFocusFromNotice = (): void => {
    if (!noticeRef.current?.contains(document.activeElement)) return;
    focusSaveOrHeader(focusFallbackRef);
  };
  const attributed = Boolean(appName) && change.source === 'agent-edit';
  const changedBy = attributed
    ? `${appName} also changed this document.`
    : 'This document also changed.';
  const message = session.dirty
    ? `${changedBy} The version you don't keep is replaced.`
    : attributed
      ? `${appName} changed this document.`
      : 'This document changed.';
  const showLabel = !session.dirty
    ? 'Show latest'
    : attributed
      ? `Keep ${appName}'s`
      : 'Keep latest';

  return (
    <Surface variant="section" boundary="bottom">
      <div ref={noticeRef} className="px-3 py-2">
        <Notice
          intent="attention"
          title="Document updated"
          data-testid="file-external-change-notice"
          detail={
            change.error
              ? `Couldn't load the latest version. ${change.error}`
              : undefined
          }
          actions={
            <>
              {session.dirty && (
                <NoticeButton
                  data-testid="file-external-change-keep"
                  disabled={change.reloading}
                  onClick={(): void => {
                    moveFocusFromNotice();
                    dismissExternalChange(session.key);
                  }}
                >
                  Keep mine
                </NoticeButton>
              )}
              <NoticeButton
                variant={session.dirty ? undefined : 'primary'}
                data-testid="file-external-change-show-latest"
                disabled={change.reloading || session.status === 'saving'}
                onClick={(): void => {
                  const ownedFocus =
                    noticeRef.current?.contains(document.activeElement) ===
                    true;
                  void reloadFromDisk(session.key).then((applied) => {
                    if (
                      applied &&
                      ownedFocus &&
                      (document.activeElement === document.body ||
                        noticeRef.current?.contains(document.activeElement))
                    ) {
                      focusFallbackRef.current?.focus();
                    }
                  });
                }}
              >
                {showLabel}
              </NoticeButton>
            </>
          }
        >
          {message}
        </Notice>
      </div>
    </Surface>
  );
}

interface FileSaveConflictNoticeProps {
  readonly session: FileViewerSession;
  readonly conflict: FileSaveConflict;
  readonly focusFallbackRef: RefObject<HTMLDivElement | null>;
  readonly handledFocusRequestRef: RefObject<number>;
  readonly appName?: string;
}

const CONFLICT_REASON_COPY: Record<
  Exclude<FileSaveConflict['reason'], 'read-unavailable'>,
  string
> = {
  overlap: "The changes overlap, so they couldn't be combined automatically.",
  'merge-skipped': "These changes couldn't be combined automatically.",
  'changed-again':
    'The document changed again. Review the choices and try again.',
  'newer-edits': 'You have newer unsaved edits. Choose how to continue.',
};

function FileSaveConflictNotice({
  session,
  conflict,
  focusFallbackRef,
  handledFocusRequestRef,
  appName,
}: FileSaveConflictNoticeProps): JSX.Element {
  const reloadFromDisk = useFileViewerStore((state) => state.reloadFromDisk);
  const overwriteWithEdits = useFileViewerStore(
    (state) => state.overwriteWithEdits,
  );
  const noticeRef = useRef<HTMLDivElement>(null);
  const busy = conflict.resolving !== null || session.status === 'saving';

  useEffect(() => {
    if (conflict.focusRequest <= handledFocusRequestRef.current) return;
    if (busy) return;
    handledFocusRequestRef.current = conflict.focusRequest;
    noticeRef.current
      ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      ?.focus();
  }, [busy, conflict.focusRequest, handledFocusRequestRef]);

  const attributed = Boolean(appName) && conflict.source === 'agent-edit';
  const showLabel = attributed
    ? `Show ${appName}'s version`
    : 'Show latest version';
  const latestUnavailable = `Couldn't get the latest version. Try ${showLabel} again.`;
  const message = [
    attributed
      ? `${appName} changed this document after you started editing.`
      : 'This document changed after you started editing.',
    conflict.reason === 'read-unavailable'
      ? latestUnavailable
      : CONFLICT_REASON_COPY[conflict.reason],
    `${showLabel} replaces your unsaved edits. Save my version replaces the newer version.`,
  ].join(' ');
  const detail =
    conflict.error === null
      ? undefined
      : conflict.error.kind === 'latest-unavailable'
        ? latestUnavailable
        : `Couldn't save your version. ${conflict.error.message}`;

  const runAction = (action: (key: string) => Promise<boolean>): void => {
    const ownedFocus =
      noticeRef.current?.contains(document.activeElement) === true;
    void action(session.key).then((resolved) => {
      if (
        resolved &&
        ownedFocus &&
        (document.activeElement === document.body ||
          noticeRef.current?.contains(document.activeElement))
      ) {
        focusSaveOrHeader(focusFallbackRef);
      }
    });
  };

  return (
    <Surface variant="section" boundary="bottom">
      <div ref={noticeRef} className="px-3 py-2">
        <Notice
          errorSource="file-save-conflict-notice"
          displayErrorCode={
            conflict.error === null && conflict.reason !== 'read-unavailable'
              ? 'external.state_changed'
              : undefined
          }
          intent="destructive"
          title="Not saved"
          data-testid="file-save-conflict-notice"
          detail={detail}
          actions={
            <>
              <NoticeButton
                data-testid="file-save-conflict-show-latest"
                disabled={busy}
                onClick={(): void => runAction(reloadFromDisk)}
              >
                {showLabel}
              </NoticeButton>
              <NoticeButton
                variant="primary"
                data-testid="file-save-conflict-save-mine"
                disabled={busy}
                onClick={(): void => runAction(overwriteWithEdits)}
              >
                Save my version
              </NoticeButton>
            </>
          }
        >
          {message}
        </Notice>
      </div>
    </Surface>
  );
}

function FileReadOnlyHint({
  renderedName,
  rawLabel,
  persistent,
  onSwitch,
  onDismiss,
}: {
  readonly renderedName: string;
  readonly rawLabel: RawViewLabelText;
  readonly persistent: boolean;
  readonly onSwitch: () => void;
  readonly onDismiss: () => void;
}): JSX.Element {
  return (
    <Surface variant="section" boundary="bottom">
      <div
        className="px-3 py-2"
        onKeyDown={(event): void => {
          if (persistent || event.key !== 'Escape') return;
          event.preventDefault();
          onDismiss();
        }}
      >
        <Notice
          intent="neutral"
          role={persistent ? 'none' : 'status'}
          title={`${renderedName} is read-only.`}
          data-testid="file-readonly-hint"
          onDismiss={persistent ? undefined : onDismiss}
          dismissLabel="Dismiss read-only notice"
          dismissTestId="file-readonly-hint-dismiss"
          actions={
            <NoticeButton
              variant="primary"
              data-testid="file-readonly-hint-switch"
              onClick={onSwitch}
            >
              {`Switch to ${rawLabel}`}
            </NoticeButton>
          }
        >
          {`Switch to ${rawLabel} to change the text.`}
        </Notice>
      </div>
    </Surface>
  );
}

function FileCombinableChangeNotice({
  session,
  appName,
}: {
  readonly session: FileViewerSession;
  readonly appName?: string;
}): JSX.Element | null {
  const change = session.combinableChange;
  if (
    !session.dirty ||
    !change ||
    session.saveConflict ||
    session.externalChange
  ) {
    return null;
  }
  const attributed = Boolean(appName) && change.source === 'agent-edit';
  return (
    <Surface variant="section" boundary="bottom">
      <div className="px-3 py-2">
        <Notice
          intent="neutral"
          role="status"
          title={
            attributed
              ? `${appName} updated this document while you were editing`
              : 'This document was updated while you were editing'
          }
          data-testid="file-combinable-change-notice"
        >
          {attributed
            ? `Save to combine your updates with ${appName}'s.`
            : 'Save to combine your updates with the newer changes.'}
        </Notice>
      </div>
    </Surface>
  );
}

const COMBINED_SAVE_NOTICE_MS = 8_000;

const COMBINED_SAVE_TITLE = 'Saved';

function combinedSaveMessage(
  appName: string | undefined,
  source: FileChangeSource | null,
): string {
  return appName && source === 'agent-edit'
    ? `Your edits and ${appName}'s changes were combined.`
    : 'Your edits and the newer changes were combined.';
}

interface CombinedSaveConfirmation {
  readonly message: string;
  readonly dismiss: () => void;
}

interface ObservedCombinedSave {
  readonly serial: number;
  readonly key: string;
  readonly revision: number;
  readonly reloadRevision: number;
  readonly bufferRevision: number;
  readonly version: string | null;
  readonly message: string;
}

function useCombinedSaveConfirmation(
  key: string,
  session: FileViewerSession | undefined,
  appName: string | undefined,
  visible: boolean,
): CombinedSaveConfirmation | null {
  const revision = session?.savedMerge?.revision ?? 0;
  const source = session?.savedMerge?.source ?? null;
  const reloadRevision = session?.reloadRevision ?? 0;
  const bufferRevision = session?.bufferRevision ?? 0;
  const version = session?.preview?.version ?? null;
  const hasSession = session !== undefined;
  const observedRef = useRef({ key, revision, hasSession });
  const serialRef = useRef(0);
  const budgetRef = useRef({ serial: 0, remainingMs: COMBINED_SAVE_NOTICE_MS });
  const [confirmation, setConfirmation] = useState<ObservedCombinedSave | null>(
    null,
  );

  useEffect(() => {
    const observed = observedRef.current;
    observedRef.current = { key, revision, hasSession };
    if (
      !hasSession ||
      !observed.hasSession ||
      observed.key !== key ||
      revision < observed.revision
    ) {
      setConfirmation(null);
      return;
    }
    if (revision === observed.revision) return;
    serialRef.current += 1;
    setConfirmation({
      serial: serialRef.current,
      key,
      revision,
      reloadRevision,
      bufferRevision,
      version,
      message: combinedSaveMessage(appName, source),
    });
  }, [
    key,
    revision,
    hasSession,
    reloadRevision,
    bufferRevision,
    version,
    appName,
    source,
  ]);

  const obsolete =
    confirmation !== null &&
    (confirmation.key !== key ||
      session === undefined ||
      session.dirty ||
      Boolean(session.externalChange) ||
      Boolean(session.combinableChange) ||
      Boolean(session.saveConflict) ||
      reloadRevision !== confirmation.reloadRevision ||
      bufferRevision !== confirmation.bufferRevision ||
      version !== confirmation.version ||
      revision !== confirmation.revision);
  const obsoleteSerial = obsolete ? confirmation.serial : null;
  useEffect(() => {
    if (obsoleteSerial === null) return;
    setConfirmation((current) =>
      current?.serial === obsoleteSerial ? null : current,
    );
  }, [obsoleteSerial]);

  const shown = obsolete ? null : confirmation;
  const shownSerial = shown?.serial ?? null;
  useEffect(() => {
    if (shownSerial === null || !visible) return;
    if (budgetRef.current.serial !== shownSerial) {
      budgetRef.current = {
        serial: shownSerial,
        remainingMs: COMBINED_SAVE_NOTICE_MS,
      };
    }
    const startedAt = Date.now();
    const timer = setTimeout((): void => {
      setConfirmation((current) =>
        current?.serial === shownSerial ? null : current,
      );
    }, budgetRef.current.remainingMs);
    return (): void => {
      clearTimeout(timer);
      if (budgetRef.current.serial === shownSerial) {
        budgetRef.current = {
          serial: shownSerial,
          remainingMs: Math.max(
            0,
            budgetRef.current.remainingMs - (Date.now() - startedAt),
          ),
        };
      }
    };
  }, [shownSerial, visible]);

  const dismiss = useCallback((): void => setConfirmation(null), []);
  return shown ? { message: shown.message, dismiss } : null;
}

function FileCombinedSaveNotice({
  confirmation,
  focusFallbackRef,
}: {
  readonly confirmation: CombinedSaveConfirmation;
  readonly focusFallbackRef: RefObject<HTMLDivElement | null>;
}): JSX.Element {
  const noticeRef = useRef<HTMLDivElement>(null);
  return (
    <Surface variant="section" boundary="bottom">
      <div ref={noticeRef} className="px-3 py-2">
        <Notice
          intent="positive"
          role="none"
          title={COMBINED_SAVE_TITLE}
          data-testid="file-combined-save-notice"
          onDismiss={(): void => {
            if (noticeRef.current?.contains(document.activeElement)) {
              focusSaveOrHeader(focusFallbackRef);
            }
            confirmation.dismiss();
          }}
          dismissLabel="Dismiss saved notice"
          dismissTestId="file-combined-save-notice-dismiss"
        >
          {confirmation.message}
        </Notice>
      </div>
    </Surface>
  );
}

const RELOAD_ANNOUNCEMENT = 'Document updated to the latest version.';
const OVERLAP_RESOLVED_ANNOUNCEMENT = 'Overlapping edits resolved.';

function FileReloadAnnouncement({
  revision,
  mergeRevision,
  mergeMessage,
  overlapRevision,
  active,
}: {
  readonly revision: number;
  readonly mergeRevision: number;
  readonly mergeMessage: string;
  readonly overlapRevision: number;
  readonly active: boolean;
}): JSX.Element {
  const [message, setMessage] = useState('');
  const announcedRef = useRef({ revision, mergeRevision, overlapRevision });
  useEffect(() => {
    const previous = announcedRef.current;
    announcedRef.current = { revision, mergeRevision, overlapRevision };
    const next =
      mergeRevision !== previous.mergeRevision
        ? mergeMessage
        : overlapRevision !== previous.overlapRevision
          ? OVERLAP_RESOLVED_ANNOUNCEMENT
          : revision !== previous.revision
            ? RELOAD_ANNOUNCEMENT
            : null;
    const clear = setTimeout(() => setMessage(''), 0);
    const announce =
      next !== null && active
        ? setTimeout(() => setMessage(next), 100)
        : undefined;
    return (): void => {
      clearTimeout(clear);
      clearTimeout(announce);
    };
  }, [revision, mergeRevision, mergeMessage, overlapRevision, active]);
  return (
    <span
      role="status"
      aria-live="polite"
      className="sr-only"
      data-testid="file-reload-announcement"
    >
      {message}
    </span>
  );
}

const DEFAULT_PREVIEW_BYTE_BUDGET = 5 * 1024 * 1024;

function formatByteBudget(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

function FileViewModeSelector({
  value,
  onChange,
  renderedMode = 'preview',
  rawLabel,
}: {
  value: FileViewMode | null;
  onChange: (next: FileViewMode) => void;
  renderedMode?: 'preview' | 'table';
  rawLabel: RawViewLabelText;
}): JSX.Element {
  return (
    <SegmentedControl<FileViewMode>
      label="View"
      semantics="toggle"
      width="content"
      dataTestId="file-view-toggle"
      value={value}
      onChange={onChange}
      options={[
        {
          value: renderedMode,
          label: renderedMode === 'table' ? 'Table' : 'Formatted',
          dataTestId: 'file-view-toggle-formatted',
        },
        {
          value: 'raw',
          label: rawLabel,
          dataTestId: 'file-view-toggle-source',
        },
      ]}
    />
  );
}

function FileImagePreview({
  request,
  resolveImageSrc,
  retryGeneration,
  scrollBinding,
}: {
  request: RemoteControlFileReadPayload;
  resolveImageSrc: NonNullable<FileViewerProps['resolveImageSrc']>;
  retryGeneration: number;
  scrollBinding?: FileContentScrollBinding;
}): JSX.Element {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'unavailable' }
    | { status: 'ready'; src: string }
  >({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    void resolveImageSrc(request)
      .then((src) => {
        if (!cancelled) {
          setState(src ? { status: 'ready', src } : { status: 'unavailable' });
        }
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'unavailable' });
      });
    return (): void => {
      cancelled = true;
    };
  }, [request, resolveImageSrc, retryGeneration]);

  return (
    <Surface
      ref={scrollBinding?.ref}
      onScroll={scrollBinding?.onScroll}
      data-testid="file-viewer-image-scroll"
      variant="well"
      padding="default"
      replay="block"
      className="flex min-h-0 flex-1 items-center justify-center overflow-auto"
    >
      {state.status === 'loading' ? (
        <LoadingRegion layout="fill" />
      ) : state.status === 'unavailable' ? (
        <span className="text-s fg-secondary">Image unavailable</span>
      ) : (
        <img
          src={state.src}
          alt={request.relativePath.split('/').pop() ?? request.relativePath}
          onLoad={scrollBinding?.onContentLoaded}
          className="max-h-full max-w-full object-contain"
        />
      )}
    </Surface>
  );
}

function FileVideoPreview({
  src,
  displayName,
  onRenderFailure,
}: {
  readonly src: string;
  readonly displayName: string;
  readonly onRenderFailure: FileRichDocumentSlot['onRenderFailure'];
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (video === null || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (
        entry?.isIntersecting === false &&
        document.pictureInPictureElement !== video
      )
        video.pause();
    });
    observer.observe(video);
    return (): void => observer.disconnect();
  }, []);
  return (
    <Surface
      variant="well"
      padding="default"
      className="flex min-h-0 flex-1 items-center justify-center"
    >
      <video
        ref={videoRef}
        src={src}
        controls
        aria-label={displayName}
        data-testid="file-viewer-video"
        onError={(event): void => {
          if (event.currentTarget.readyState === HTMLMediaElement.HAVE_NOTHING)
            onRenderFailure('parse-failed');
        }}
        className="max-h-full max-w-full"
      />
    </Surface>
  );
}

type FileDocumentPreviewState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly bytes: ArrayBuffer }
  | { readonly status: 'video'; readonly src: string }
  | { readonly status: 'too-large'; readonly maxBytes: number }
  | { readonly status: 'fetch-failed'; readonly message?: string }
  | { readonly status: 'password-protected' }
  | { readonly status: 'corrupt' }
  | { readonly status: 'parse-failed' };

const PREVIEW_DEFECT_IDENTIFIER = 'office-preview';

function readProperty(value: unknown, key: string): unknown {
  try {
    return typeof value === 'object' && value !== null
      ? Reflect.get(value, key)
      : undefined;
  } catch {
    return undefined;
  }
}

function recordPreviewDefect(error: unknown): void {
  try {
    const failed = readProperty(error, 'failure') ?? error;
    const name = AppErrorClassSchema.safeParse(readProperty(failed, 'name'));
    const errno = AppErrorErrnoSchema.safeParse(readProperty(failed, 'code'));
    recordSurfacedError({
      chokePoint: 'notice',
      identifier: PREVIEW_DEFECT_IDENTIFIER,
      surface: 'inline',
      error: createAppError('app.unexpected', {
        detail: {
          name: name.success ? name.data : 'Error',
          message: PREVIEW_DEFECT_IDENTIFIER,
          ...(errno.success ? { errno: errno.data } : {}),
        },
      }),
    });
  } catch {}
}

function FilePreviewMessage({
  title,
  description,
  action,
  actionGap,
  testId,
  errorKind,
}: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly action?: ReactNode;
  readonly actionGap?: 'item';
  readonly testId: string;
  readonly errorKind?: string;
}): JSX.Element {
  const text = (
    <>
      <p className="text-s font-medium fg-primary">{title}</p>
      <p className="text-xs fg-secondary">{description}</p>
    </>
  );
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col items-center justify-center ${actionGap === 'item' ? 'gap-3' : 'gap-2'} p-6 text-center`}
      data-testid={testId}
      data-error-kind={errorKind}
    >
      {actionGap === 'item' ? (
        <Stack gap="inline" align="center">
          {text}
        </Stack>
      ) : (
        text
      )}
      {action}
    </div>
  );
}

interface FileDocumentPreviewProps {
  readonly request: RemoteControlFileReadPayload;
  readonly renderKind: RichDocumentRenderKind | 'image';
  readonly resolveDocumentBytes: NonNullable<
    FileViewerProps['resolveDocumentBytes']
  >;
  readonly renderRichDocument: NonNullable<
    FileViewerProps['renderRichDocument']
  >;
  readonly displayName: string;
  readonly documentRecoveryHint: string;
  readonly headerActions?: ReactNode;
  readonly unsupportedFileAction?: ReactNode;
  readonly unsupportedFileActionGap?: 'item';
  readonly renderPathBreadcrumb?: FileViewerProps['renderPathBreadcrumb'];
  readonly trailingHeaderActions?: ReactNode;
  readonly documentRetryGeneration: number;
  readonly deferMissing: boolean;
  readonly resolveVideoSrc?: FileViewerProps['resolveVideoSrc'];
}

function FileDocumentPreview({
  request,
  renderKind,
  resolveDocumentBytes,
  renderRichDocument,
  displayName,
  documentRecoveryHint,
  headerActions,
  unsupportedFileAction,
  unsupportedFileActionGap,
  renderPathBreadcrumb,
  trailingHeaderActions,
  documentRetryGeneration,
  deferMissing,
  resolveVideoSrc,
}: FileDocumentPreviewProps): JSX.Element {
  const requestKey = fileViewerKey(request);
  const activeRequestKey = useRef(requestKey);
  activeRequestKey.current = requestKey;
  const [state, setState] = useState<FileDocumentPreviewState>({
    status: 'loading',
  });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let videoSrc: string | null = null;
    const streamed =
      renderKind === 'video' ? (resolveVideoSrc?.(request) ?? null) : null;
    if (streamed !== null) {
      setState({ status: 'video', src: streamed });
      return (): void => {
        active = false;
        controller.abort();
      };
    }
    setState({ status: 'loading' });
    void resolveDocumentBytes(request, controller.signal).then(
      (result) => {
        if (!active || controller.signal.aborted) return;
        if (result.status === 'failed') {
          setState({ status: 'fetch-failed', message: result.message });
          return;
        }
        if (result.status === 'ready' && renderKind === 'video') {
          const type =
            fileExtension(request.relativePath) === 'webm'
              ? 'video/webm'
              : 'video/mp4';
          videoSrc = URL.createObjectURL(new Blob([result.bytes], { type }));
          setState({ status: 'video', src: videoSrc });
          return;
        }
        setState(result);
      },
      () => {
        if (active) setState({ status: 'fetch-failed' });
      },
    );
    return (): void => {
      active = false;
      controller.abort();
      if (videoSrc !== null) URL.revokeObjectURL(videoSrc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    requestKey,
    resolveDocumentBytes,
    resolveVideoSrc,
    documentRetryGeneration,
  ]);

  const onRenderFailure = useCallback(
    (failure: FileDocumentRenderFailure, error?: unknown): void => {
      if (activeRequestKey.current !== requestKey) return;
      if (failure !== 'worker-defect') {
        setState({ status: failure });
        return;
      }
      recordPreviewDefect(error);
      setState({ status: 'parse-failed' });
    },
    [requestKey],
  );

  let body: JSX.Element;
  if (
    state.status === 'too-large' ||
    (state.status === 'fetch-failed' && !deferMissing) ||
    state.status === 'password-protected' ||
    state.status === 'corrupt' ||
    state.status === 'parse-failed'
  ) {
    const video = renderKind === 'video';
    const copy =
      state.status === 'too-large'
        ? `${displayName} exceeds the ${formatByteBudget(state.maxBytes)} ${video ? 'video' : 'document'} preview limit.`
        : state.status === 'fetch-failed'
          ? (state.message ?? `${displayName} could not be loaded for preview.`)
          : state.status === 'password-protected'
            ? `${displayName} is password-protected and cannot be previewed.`
            : state.status === 'parse-failed'
              ? video
                ? `${displayName} can't be played in the app.`
                : `${displayName} could not be converted for preview. ${documentRecoveryHint}`
              : `${displayName} is damaged or invalid and cannot be previewed.`;
    body = (
      <FilePreviewMessage
        title={
          video ? 'Video preview unavailable' : 'Document preview unavailable'
        }
        description={copy}
        action={unsupportedFileAction}
        actionGap={unsupportedFileActionGap}
        testId="file-viewer-document-error"
        errorKind={state.status}
      />
    );
  } else {
    body = (
      <div
        className={`${REPLAY_BLOCK_CLASS} flex min-h-0 flex-1 flex-col`}
        data-testid="file-viewer-document"
      >
        {state.status === 'video' ? (
          <FileVideoPreview
            src={state.src}
            displayName={displayName}
            onRenderFailure={onRenderFailure}
          />
        ) : state.status !== 'ready' ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <LoadingRegion layout="fill" />
          </div>
        ) : (
          renderRichDocument({
            bytes: state.bytes,
            request,
            displayName,
            renderKind,
            onRenderFailure,
            onDefect: recordPreviewDefect,
          })
        )}
      </div>
    );
  }
  const pathSlot = renderPathBreadcrumb?.(request.relativePath) ?? null;
  if (
    pathSlot == null &&
    headerActions == null &&
    trailingHeaderActions == null
  )
    return body;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="file-viewer">
      <Surface variant="section" boundary="bottom">
        <div
          className="flex items-center gap-1 px-3 py-1.5 text-xs"
          data-testid="file-viewer-document-header"
        >
          {pathSlot !== null ? (
            <div className="flex min-w-0 flex-1 items-center overflow-hidden">
              {pathSlot}
            </div>
          ) : renderPathBreadcrumb === undefined ? (
            <span className="min-w-0 flex-1 truncate fg-secondary">
              {displayName}
            </span>
          ) : (
            <div className="min-w-0 flex-1" />
          )}
          {headerActions}
          {trailingHeaderActions}
        </div>
      </Surface>
      {body}
    </div>
  );
}

export function FileDocumentView({
  request,
  renderKind,
  resolveDocumentBytes,
  resolveVideoSrc,
  renderRichDocument,
  displayName,
  documentRecoveryHint = 'Download it to open in its native app.',
  documentRetryGeneration = 0,
}: {
  readonly request: RemoteControlFileReadPayload;
  readonly renderKind: RichDocumentRenderKind | 'image';
  readonly resolveDocumentBytes: NonNullable<
    FileViewerProps['resolveDocumentBytes']
  >;
  readonly resolveVideoSrc?: FileViewerProps['resolveVideoSrc'];
  readonly renderRichDocument: NonNullable<
    FileViewerProps['renderRichDocument']
  >;
  readonly displayName: string;
  readonly documentRecoveryHint?: string;
  readonly documentRetryGeneration?: number;
}): JSX.Element {
  return (
    <FileDocumentPreview
      key={`${fileViewerKey(request)}:${renderKind}`}
      request={request}
      renderKind={renderKind}
      resolveDocumentBytes={resolveDocumentBytes}
      resolveVideoSrc={resolveVideoSrc}
      renderRichDocument={renderRichDocument}
      displayName={displayName}
      documentRecoveryHint={documentRecoveryHint}
      documentRetryGeneration={documentRetryGeneration}
      deferMissing={false}
    />
  );
}

export function FileViewer(props: FileViewerProps): JSX.Element {
  const alternate = props.alternateContent !== undefined;
  const kind = resolveFileRenderKind({ path: props.request.relativePath });
  const key = fileViewerKey(props.request);
  const session = useFileViewerStore((state) => state.files[key]);
  const defaultCanEdit = useFileViewerStore((state) => state.canEdit);
  const saveFile = useFileViewerStore((state) => state.saveFile);
  const discardEdits = useFileViewerStore((state) => state.discardEdits);
  const setViewMode = useFileViewerStore((state) => state.setViewMode);
  const editable =
    session?.preview?.truncated === false &&
    (session.canEdit ?? defaultCanEdit) &&
    props.renderEditor !== undefined;
  const alternateHeaderRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const alternateRawFocusRef = useRef<string | null>(null);
  const focusContext = JSON.stringify([key, editable]);
  const changeViewMode = (next: FileViewMode): void => {
    alternateRawFocusRef.current =
      alternate && next === 'raw' ? focusContext : null;
    setViewMode(key, next);
    props.onViewModeChange?.(next);
  };
  useEffect(() => {
    if (alternateRawFocusRef.current === null) return;
    if (
      alternateRawFocusRef.current !== focusContext ||
      props.active === false
    ) {
      alternateRawFocusRef.current = null;
      return;
    }
    if (alternate) return;
    alternateRawFocusRef.current = null;
    if ((props.viewMode ?? session?.viewMode) !== 'raw') return;
    const header = viewerRef.current?.querySelector<HTMLElement>(
      '[data-testid="file-viewer-header"]',
    );
    if (!header) return;
    const { activeElement: active, body } = header.ownerDocument;
    if (active !== body && active !== null && !header.contains(active)) return;
    header
      ?.querySelector<HTMLButtonElement>(
        '[data-testid="file-view-toggle-source"]',
      )
      ?.focus({ preventScroll: true });
  }, [
    alternate,
    focusContext,
    props.active,
    props.viewMode,
    session?.viewMode,
  ]);
  const handledFocusRequestRef = useRef(0);
  const saveConflict = session?.saveConflict ?? null;
  useEffect(() => {
    if (saveConflict === null) handledFocusRequestRef.current = 0;
  }, [saveConflict]);
  const mergeMessage = `${COMBINED_SAVE_TITLE}. ${combinedSaveMessage(
    props.appName,
    session?.savedMerge?.source ?? null,
  )}`;
  const combinedSave = useCombinedSaveConfirmation(
    key,
    session,
    props.appName,
    props.active !== false,
  );
  return (
    <div ref={viewerRef} className="flex h-full min-h-0 flex-col">
      {session && (
        <FileReloadAnnouncement
          key={key}
          revision={session.reloadRevision ?? 0}
          mergeRevision={session.savedMerge?.revision ?? 0}
          mergeMessage={mergeMessage}
          overlapRevision={session.overlapResolvedRevision ?? 0}
          active={props.active !== false}
        />
      )}
      <div
        className={alternate ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
        inert={alternate}
      >
        <FileViewerBody
          {...props}
          onChangeViewMode={changeViewMode}
          searchShortcutActive={!alternate && props.searchShortcutActive}
          suppressStatusChrome={alternate}
          handledFocusRequestRef={handledFocusRequestRef}
          combinedSave={combinedSave}
        />
      </div>
      {alternate && (
        <>
          <Surface variant="section" boundary="frame">
            <div
              ref={alternateHeaderRef}
              tabIndex={-1}
              className="flex items-center gap-1 px-3 py-1.5 text-xs outline-none"
              data-testid="file-viewer-header"
            >
              <div className="min-w-0 flex-1 truncate fg-secondary">
                {props.renderPathBreadcrumb?.(props.request.relativePath) ??
                  props.request.relativePath}
                {session?.dirty === true && (
                  <span
                    className="pl-1 fg-warning"
                    data-testid="file-viewer-dirty"
                  >
                    •
                  </span>
                )}
              </div>
              {session && (
                <FileStatusActions
                  session={session}
                  editable={editable}
                  savedContentNotice
                  focusFallbackRef={alternateHeaderRef}
                  onDiscard={() => discardEdits(key)}
                  onSave={() => {
                    void saveFile(key);
                  }}
                />
              )}
              {props.headerActions}
              {session?.preview?.truncated !== true &&
                (kind === 'markdown' ||
                  kind === 'html' ||
                  props.request.relativePath.toLowerCase().endsWith('.csv') ||
                  isNotebookPath(props.request.relativePath)) && (
                  <FileViewModeSelector
                    value={null}
                    renderedMode={
                      props.request.relativePath.toLowerCase().endsWith('.csv')
                        ? 'table'
                        : 'preview'
                    }
                    rawLabel={resolveRawViewLabel(props.rawViewLabel, editable)}
                    onChange={changeViewMode}
                  />
                )}
              {props.trailingHeaderActions}
            </div>
          </Surface>
          {session?.overlap ? (
            <FileOverlapNotice
              session={session}
              overlap={session.overlap}
              onFocusFallback={(): void =>
                focusSaveOrHeader(alternateHeaderRef)
              }
              handledFocusRequestRef={handledFocusRequestRef}
              appName={props.appName}
              onAskToKeepEdits={props.onAskToKeepEdits}
            />
          ) : (
            session &&
            saveConflict && (
              <FileSaveConflictNotice
                session={session}
                conflict={saveConflict}
                focusFallbackRef={alternateHeaderRef}
                handledFocusRequestRef={handledFocusRequestRef}
                appName={props.appName}
              />
            )
          )}
          {session && (
            <FileExternalChangeNotice
              session={session}
              focusFallbackRef={alternateHeaderRef}
              appName={props.appName}
            />
          )}
          {session && (
            <FileCombinableChangeNotice
              session={session}
              appName={props.appName}
            />
          )}
          {combinedSave && (
            <FileCombinedSaveNotice
              confirmation={combinedSave}
              focusFallbackRef={alternateHeaderRef}
            />
          )}
          {props.alternateContent}
        </>
      )}
    </div>
  );
}

interface RevealTarget {
  readonly identity: string;
  readonly line: number;
  readonly lineEnd: number;
}

interface RevealComposition {
  fileKey: string | null;
  generation: number;
  sequence: number;
  identity: string | null;
  reveal: FileLineReveal | undefined;
  suppressedHosts: Set<string>;
}

function overlapRevealTarget(
  overlap: FileOverlapComparison,
  content: string,
): RevealTarget | null {
  const index = firstUnresolvedPassage(overlap);
  const region = index === null ? undefined : overlap.regions[index];
  if (!region) return null;
  const totalLines = Math.max(
    1,
    content.split('\n').length - (content.endsWith('\n') ? 1 : 0),
  );
  const line = Math.min(Math.max(1, region.oursLines.line), totalLines);
  const lineEnd = Math.min(
    Math.max(line, region.oursLines.line + region.oursLines.lineCount - 1),
    totalLines,
  );
  return {
    identity: JSON.stringify([
      'overlap',
      overlap.generation,
      overlap.latest.version,
      region.index,
      line,
      lineEnd,
    ]),
    line,
    lineEnd,
  };
}

function composeReveal(
  state: RevealComposition,
  fileKey: string,
  generation: number,
  host: FileLineReveal | undefined,
  overlapActive: boolean,
  overlapTarget: RevealTarget | null,
): FileLineReveal | undefined {
  if (state.fileKey !== fileKey || state.generation !== generation) {
    state.fileKey = fileKey;
    state.generation = generation;
    state.identity = null;
    state.reveal = undefined;
    state.suppressedHosts.clear();
  }
  const hostIdentity = host
    ? JSON.stringify(['host', host.line, host.lineEnd, host.revision])
    : null;
  let target: RevealTarget | null = null;
  if (overlapActive) {
    if (hostIdentity !== null) state.suppressedHosts.add(hostIdentity);
    target = overlapTarget;
  } else if (
    host &&
    hostIdentity !== null &&
    !state.suppressedHosts.has(hostIdentity)
  ) {
    target = {
      identity: hostIdentity,
      line: host.line,
      lineEnd: host.lineEnd ?? host.line,
    };
  }
  const identity = target?.identity ?? null;
  if (identity !== state.identity) {
    state.identity = identity;
    if (target === null) {
      state.reveal = undefined;
    } else {
      state.sequence += 1;
      state.reveal = {
        line: target.line,
        lineEnd: target.lineEnd,
        revision: state.sequence,
      };
    }
  }
  return state.reveal;
}

interface FileViewerBodyProps extends FileViewerProps {
  readonly suppressStatusChrome?: boolean;
  readonly onChangeViewMode: (next: FileViewMode) => void;
  readonly handledFocusRequestRef: RefObject<number>;
  readonly combinedSave: CombinedSaveConfirmation | null;
}

function FileViewerBody({
  request,
  requestRenderKind,
  supportedDocumentKinds = ['pdf'],
  renderEditor,
  onOpenRelativePath,
  resolveAssetSrc,
  resolveHtmlAsset,
  resolveImageSrc,
  resolveDocumentBytes,
  resolveVideoSrc,
  renderRichDocument,
  renderImageDocument,
  documentDisplayName,
  documentRecoveryHint = 'Download it to open in its native app.',
  imageRetryGeneration = 0,
  documentRetryGeneration = 0,
  viewMode,
  searchShortcutActive = false,
  previewSearchControl,
  onPreviewSearchControlApplied,
  onPreviewSearchStateChange,
  previewSearchPresentation,
  previewSearchControlled,
  onPreviewSearchRequest,
  onChangeViewMode,
  headerActions,
  renderPathBreadcrumb,
  trailingHeaderActions,
  unsupportedFileAction,
  unsupportedFileActionGap,
  previewByteBudget = DEFAULT_PREVIEW_BYTE_BUDGET,
  deferMissing = false,
  contentScrollBinding,
  revealLine,
  rawViewLabel,
  active = true,
  suppressStatusChrome = false,
  handledFocusRequestRef,
  combinedSave,
  appName,
  onAskToKeepEdits,
  diagramSaveDestination,
}: FileViewerBodyProps): JSX.Element {
  const key = fileViewerKey(request);
  const documentName = request.relativePath.split('/').pop() ?? '';
  const downloadDestination = useMemo(
    (): MermaidSaveDestination => ({
      kind: 'download',
      documentId: key,
      documentName,
    }),
    [key, documentName],
  );
  const headerRowRef = useRef<HTMLDivElement>(null);
  const renderedRegionRef = useRef<HTMLDivElement>(null);
  const [hintContext, setHintContext] = useState<string | null>(null);
  const pendingRawFocusRef = useRef<string | null>(null);
  const guardedKeyRef = useRef<string | null>(null);
  const guardRawActivationRef = useRef(false);
  const revealRequestKey = JSON.stringify([
    key,
    revealLine?.line,
    revealLine?.lineEnd,
    revealLine?.revision,
  ]);
  const [settledRevealRequest, setSettledRevealRequest] = useState<
    string | null
  >(null);
  const revealCompositionRef = useRef<RevealComposition>({
    fileKey: null,
    generation: 0,
    sequence: 0,
    identity: null,
    reveal: undefined,
    suppressedHosts: new Set(),
  });
  const session = useFileViewerStore((state) => state.files[key]);
  const revealReady =
    settledRevealRequest === revealRequestKey &&
    (session?.dirty === true ||
      (session?.status !== 'loading' && session?.status !== 'error'));
  const defaultCanEdit = useFileViewerStore((state) => state.canEdit);

  const openFile = useFileViewerStore((state) => state.openFile);
  const updateContent = useFileViewerStore((state) => state.updateContent);
  const saveFile = useFileViewerStore((state) => state.saveFile);
  const discardEdits = useFileViewerStore((state) => state.discardEdits);

  const requestKind = resolveFileRenderKind({
    path: request.relativePath,
    language: undefined,
  });
  const effectiveRequestKind = requestRenderKind ?? requestKind;
  const documentRenderer =
    effectiveRequestKind === 'image'
      ? renderImageDocument
      : isRichDocumentRenderKind(effectiveRequestKind) &&
          supportedDocumentKinds.includes(effectiveRequestKind)
        ? renderRichDocument
        : undefined;
  const rendersAsDocument =
    resolveDocumentBytes != null && documentRenderer != null;
  const rendersAsImage =
    effectiveRequestKind === 'image' &&
    !rendersAsDocument &&
    resolveImageSrc != null;

  useEffect(() => {
    if (rendersAsImage || rendersAsDocument) return;
    let current = true;
    void openFile(request).then(() => {
      if (current) setSettledRevealRequest(revealRequestKey);
    });
    return (): void => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRequestKey, openFile, rendersAsDocument, rendersAsImage]);

  const committedViewMode = session?.preview
    ? (viewMode ?? session.viewMode)
    : null;
  const hintEditable =
    session?.preview?.truncated === false &&
    (session.canEdit ?? defaultCanEdit) &&
    renderEditor !== undefined;
  useEffect(() => {
    setHintContext(null);
    guardedKeyRef.current = null;
    guardRawActivationRef.current = false;
    if (
      pendingRawFocusRef.current !== key ||
      !hintEditable ||
      !active ||
      suppressStatusChrome ||
      committedViewMode !== 'raw'
    ) {
      pendingRawFocusRef.current = null;
    }
  }, [key, hintEditable, active, committedViewMode, suppressStatusChrome]);

  useEffect(() => {
    if (pendingRawFocusRef.current !== key) return;
    if (committedViewMode !== 'raw') return;
    pendingRawFocusRef.current = null;
    const header = headerRowRef.current;
    if (!header) return;
    const { activeElement: active, body } = header.ownerDocument;
    if (active !== null && active !== body && !header.contains(active)) return;
    header
      ?.querySelector<HTMLButtonElement>(
        '[data-testid="file-view-toggle-source"]',
      )
      ?.focus();
  }, [committedViewMode, key]);

  if (rendersAsImage && resolveImageSrc) {
    const imagePreview = (
      <FileImagePreview
        request={request}
        resolveImageSrc={resolveImageSrc}
        retryGeneration={imageRetryGeneration}
        scrollBinding={contentScrollBinding}
      />
    );
    if (
      (headerActions === undefined || headerActions === null) &&
      (trailingHeaderActions === undefined || trailingHeaderActions === null)
    ) {
      return imagePreview;
    }
    const imagePathSlot = renderPathBreadcrumb?.(request.relativePath) ?? null;
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="file-viewer">
        <Surface variant="section" boundary="bottom">
          <div
            className="flex items-center gap-1 px-3 py-1.5 text-xs"
            data-testid="file-viewer-image-header"
          >
            {imagePathSlot !== null ? (
              <div className="flex min-w-0 flex-1 items-center overflow-hidden">
                {imagePathSlot}
              </div>
            ) : renderPathBreadcrumb === undefined ? (
              <span className="min-w-0 flex-1 truncate fg-secondary">
                {request.relativePath}
              </span>
            ) : (
              <div className="min-w-0 flex-1" />
            )}
            {headerActions}
            {trailingHeaderActions}
          </div>
        </Surface>
        {imagePreview}
      </div>
    );
  }

  if (
    rendersAsDocument &&
    resolveDocumentBytes &&
    documentRenderer &&
    (effectiveRequestKind === 'image' ||
      isRichDocumentRenderKind(effectiveRequestKind))
  ) {
    return (
      <FileDocumentPreview
        key={`${key}:${effectiveRequestKind}`}
        request={request}
        renderKind={effectiveRequestKind}
        resolveDocumentBytes={resolveDocumentBytes}
        renderRichDocument={documentRenderer}
        displayName={documentDisplayName ?? request.relativePath}
        documentRecoveryHint={documentRecoveryHint}
        renderPathBreadcrumb={renderPathBreadcrumb}
        trailingHeaderActions={trailingHeaderActions}
        documentRetryGeneration={documentRetryGeneration}
        deferMissing={deferMissing}
        resolveVideoSrc={resolveVideoSrc}
        headerActions={headerActions}
        unsupportedFileAction={unsupportedFileAction}
        unsupportedFileActionGap={unsupportedFileActionGap}
      />
    );
  }

  if (!session || (session.status === 'loading' && session.preview === null)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <LoadingRegion layout="fill" />
      </div>
    );
  }

  if (session.status === 'error' && session.preview === null) {
    const missing = session.error?.startsWith('File not found:') === true;
    if (missing) {
      if (deferMissing) {
        return (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <LoadingRegion layout="fill" />
          </div>
        );
      }
      return (
        <div
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          data-testid="file-viewer-missing"
        >
          <p className="text-s font-medium fg-primary">File does not exist</p>
          <p className="text-xs fg-secondary">
            {documentDisplayName ?? request.relativePath} could not be found. It
            may have been moved, renamed, or deleted.
          </p>
        </div>
      );
    }
    if (session.error?.includes('Binary files cannot be read') === true) {
      return (
        <div className="flex h-full min-h-0 flex-col" data-testid="file-viewer">
          <Surface variant="section" boundary="bottom">
            <div
              className="flex items-center gap-1 px-3 py-1.5 text-xs"
              data-testid="file-viewer-unsupported-header"
            >
              {renderPathBreadcrumb ? (
                <div className="flex min-w-0 flex-1 items-center overflow-hidden">
                  {renderPathBreadcrumb(request.relativePath)}
                </div>
              ) : (
                <span className="min-w-0 flex-1 truncate fg-secondary">
                  {request.relativePath}
                </span>
              )}
              {headerActions}
              {trailingHeaderActions}
            </div>
          </Surface>
          <FilePreviewMessage
            title="Unsupported file type"
            description={
              <>
                {documentDisplayName ?? request.relativePath} cannot be
                previewed.
              </>
            }
            action={unsupportedFileAction}
            actionGap={unsupportedFileActionGap}
            testId="file-viewer-unsupported"
          />
        </div>
      );
    }
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <ErrorState
          space="panel"
          testId="file-error"
          message={session.error ?? "Couldn't read the file."}
        />
      </div>
    );
  }

  const preview = session.preview;
  if (!preview) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <LoadingRegion layout="fill" />
      </div>
    );
  }

  const kind = requestRenderKind ?? resolveFileRenderKind(preview);
  const isCsv = preview.path.toLowerCase().endsWith('.csv');
  const isNotebook = kind === 'code' && isNotebookPath(preview.path);
  const notebookParse =
    isNotebook && !preview.truncated
      ? parseNotebookCached(session.content)
      : null;
  const notebookFormattable =
    isNotebook &&
    (preview.truncated
      ? resolveDocumentBytes !== undefined
      : notebookParse?.status === 'ok');
  const notebookNotice: string | null = !isNotebook
    ? null
    : preview.truncated
      ? notebookFormattable
        ? null
        : 'This notebook is too large to preview here. Showing the start of its source.'
      : notebookParse?.status === 'failed'
        ? notebookParseFailureNotice(notebookParse.reason)
        : null;
  const showToggle =
    notebookFormattable ||
    (!preview.truncated && (kind === 'markdown' || kind === 'html' || isCsv));
  const requestedViewMode = viewMode ?? session.viewMode;
  const effectiveViewMode: FileViewMode =
    isCsv && requestedViewMode === 'preview'
      ? 'table'
      : !isCsv && requestedViewMode === 'table'
        ? 'preview'
        : requestedViewMode;
  const inRawMode = !showToggle || effectiveViewMode === 'raw';
  const editable =
    !preview.truncated &&
    (session.canEdit ?? defaultCanEdit) &&
    renderEditor !== undefined;
  const rawLabel = resolveRawViewLabel(rawViewLabel, editable);
  const renderedName =
    isCsv && effectiveViewMode === 'table' ? 'Table view' : 'Formatted view';
  const currentHintContext = JSON.stringify([key, effectiveViewMode, editable]);
  if (hintContext !== null && hintContext !== currentHintContext) {
    setHintContext(null);
  }
  const rendersPreview =
    (!inRawMode || preview.truncated) &&
    (kind === 'markdown' || kind === 'html');
  const rendersTable = !inRawMode && isCsv && effectiveViewMode === 'table';
  const editableRenderedView = editable && !inRawMode;
  const transientHintVisible =
    editableRenderedView &&
    kind !== 'html' &&
    hintContext === currentHintContext;
  const persistentHtmlHint = editableRenderedView && kind === 'html';

  const rawSegment = (): HTMLButtonElement | null =>
    headerRowRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="file-view-toggle-source"]',
    ) ?? null;
  const switchToRawFromHint = (): void => {
    pendingRawFocusRef.current = key;
    setHintContext(null);
    onChangeViewMode('raw');
  };
  const dismissHint = (): void => {
    setHintContext(null);
    guardedKeyRef.current = null;
    guardRawActivationRef.current = false;
    renderedRegionRef.current?.focus({ preventScroll: true });
  };
  const onEditAttempt = (pressedKey: string): void => {
    setHintContext(currentHintContext);
    guardedKeyRef.current = pressedKey;
    guardRawActivationRef.current = true;
    rawSegment()?.focus();
  };

  const overlap = editable ? (session.overlap ?? null) : null;
  const effectiveReveal = composeReveal(
    revealCompositionRef.current,
    key,
    session.generation ?? overlap?.generation ?? 0,
    revealLine,
    overlap !== null,
    overlap !== null && inRawMode
      ? overlapRevealTarget(overlap, session.content)
      : null,
  );
  const effectiveRevealReady = revealReady;

  const rawBody: ReactNode =
    editable && renderEditor ? (
      renderEditor({
        value: session.content,
        language: preview.language,
        filePath: preview.path,
        dirty: session.dirty,
        onChange: (next): void => updateContent(key, next),
        onSave: (): void => {
          void saveFile(key);
        },
        reveal: effectiveReveal,
        revealReady: effectiveRevealReady,
      })
    ) : (
      <FileReadOnlyCode
        content={session.content}
        scrollBinding={contentScrollBinding}
        reveal={effectiveReveal}
        revealReady={effectiveRevealReady}
        fileIdentity={key}
      />
    );

  let renderedBody: ReactNode = null;
  if (rendersPreview && kind === 'markdown') {
    renderedBody = (
      <FileMarkdownPreview
        content={session.content}
        onOpenRelativePath={onOpenRelativePath}
        resolveAssetSrc={resolveAssetSrc}
        scrollBinding={contentScrollBinding}
        diagramSaveDestination={diagramSaveDestination ?? downloadDestination}
      />
    );
  } else if (rendersPreview && kind === 'html') {
    renderedBody = (
      <FileHtmlPreview
        content={session.content}
        title={preview.path}
        resolveAssetSrc={resolveAssetSrc}
        resolveHtmlAsset={resolveHtmlAsset}
      />
    );
  } else if (rendersTable) {
    renderedBody = (
      <FileCsvPreview
        content={session.content}
        scrollBinding={contentScrollBinding}
      />
    );
  } else if (!inRawMode && notebookFormattable) {
    renderedBody = (
      <FileNotebookPreview
        request={request}
        parsed={notebookParse}
        truncated={preview.truncated}
        version={preview.version}
        resolveDocumentBytes={resolveDocumentBytes}
        documentRetryGeneration={documentRetryGeneration}
        rawBody={rawBody}
        onOpenRelativePath={onOpenRelativePath}
        resolveAssetSrc={resolveAssetSrc}
        scrollBinding={contentScrollBinding}
      />
    );
  }
  const body: ReactNode =
    renderedBody === null ? (
      rawBody
    ) : (
      <FileRenderedRegion
        ref={renderedRegionRef}
        label={renderedName}
        description={
          editableRenderedView
            ? `Read-only. Switch to ${rawLabel} to change the text.`
            : 'Read-only.'
        }
        onEditAttempt={
          editableRenderedView && kind !== 'html' ? onEditAttempt : undefined
        }
      >
        {renderedBody}
      </FileRenderedRegion>
    );
  const showTruncationBanner =
    preview.truncated &&
    notebookNotice === null &&
    !(notebookFormattable && !inRawMode);

  const pathSlot = renderPathBreadcrumb?.(preview.path) ?? null;
  const pathVisible = renderPathBreadcrumb === undefined || pathSlot !== null;
  const dirtyMarker =
    !suppressStatusChrome && session.dirty ? (
      <span
        className="pl-1 shrink-0 fg-warning"
        data-testid="file-viewer-dirty"
      >
        •
      </span>
    ) : null;
  const showHeaderRow =
    pathVisible ||
    dirtyMarker !== null ||
    (!suppressStatusChrome && fileStatusActionsVisible(session, editable)) ||
    headerActions != null ||
    showToggle ||
    trailingHeaderActions != null;

  return (
    <FilePreviewSearch
      searchShortcutActive={searchShortcutActive}
      key={key}
      resetKey={effectiveViewMode}
      enabled={
        !inRawMode ||
        !editable ||
        (preview.truncated && (kind === 'markdown' || kind === 'html'))
      }
      remote={kind === 'html' && (!inRawMode || preview.truncated)}
      control={previewSearchControl}
      onControlApplied={onPreviewSearchControlApplied}
      onStateChange={onPreviewSearchStateChange}
      presentation={previewSearchPresentation}
      controlled={previewSearchControlled}
      onSearchRequest={onPreviewSearchRequest}
      onViewerKeyDown={(event): void => {
        if (!editable || event.defaultPrevented) return;
        if (!isShortcutEvent(event.nativeEvent, 's')) return;
        event.preventDefault();
        if (session.dirty && session.status !== 'saving') void saveFile(key);
      }}
      header={
        <>
          {showHeaderRow && (
            <Surface variant="section" boundary="bottom">
              <div
                ref={headerRowRef}
                tabIndex={-1}
                className="flex items-center gap-1 px-3 py-1.5 text-xs outline-none"
                data-testid="file-viewer-header"
                onKeyDownCapture={(event): void => {
                  if (!guardRawActivationRef.current) return;
                  if (!keyFromHeaderDom(event)) return;
                  const activation = event.key === 'Enter' || event.key === ' ';
                  if (
                    event.repeat &&
                    (activation || event.key === guardedKeyRef.current)
                  ) {
                    event.preventDefault();
                    return;
                  }
                  if (!event.repeat && activation) {
                    guardRawActivationRef.current = false;
                    guardedKeyRef.current = null;
                  }
                }}
                onKeyUpCapture={(event): void => {
                  if (!keyFromHeaderDom(event)) return;
                  const revealingKey = guardedKeyRef.current === event.key;
                  if (revealingKey) guardedKeyRef.current = null;
                  if (
                    revealingKey ||
                    (guardRawActivationRef.current &&
                      (event.key === 'Enter' || event.key === ' '))
                  ) {
                    event.preventDefault();
                  }
                }}
                onKeyDown={(event): void => {
                  if (
                    event.key === 'Escape' &&
                    transientHintVisible &&
                    event.target === rawSegment()
                  ) {
                    event.preventDefault();
                    dismissHint();
                  }
                }}
              >
                {pathSlot !== null ? (
                  <div className="flex min-w-0 flex-1 items-center overflow-hidden">
                    {pathSlot}
                    {dirtyMarker}
                  </div>
                ) : renderPathBreadcrumb === undefined ? (
                  <span className="min-w-0 flex-1 truncate fg-secondary">
                    {preview.path}
                    {dirtyMarker}
                  </span>
                ) : (
                  <div className="flex min-w-0 flex-1 items-center overflow-hidden">
                    {dirtyMarker}
                  </div>
                )}
                {!suppressStatusChrome && (
                  <FileStatusActions
                    session={session}
                    editable={editable}
                    focusFallbackRef={headerRowRef}
                    onDiscard={() => discardEdits(key)}
                    onSave={() => {
                      void saveFile(key);
                    }}
                  />
                )}
                {headerActions}
                {showToggle && (
                  <FileViewModeSelector
                    value={effectiveViewMode}
                    renderedMode={isCsv ? 'table' : 'preview'}
                    rawLabel={rawLabel}
                    onChange={onChangeViewMode}
                  />
                )}
                {trailingHeaderActions}
              </div>
            </Surface>
          )}
          {!suppressStatusChrome &&
            (session.overlap ? (
              <FileOverlapNotice
                session={session}
                overlap={session.overlap}
                onFocusFallback={(): void => focusSaveOrHeader(headerRowRef)}
                handledFocusRequestRef={handledFocusRequestRef}
                appName={appName}
                onAskToKeepEdits={onAskToKeepEdits}
              />
            ) : (
              session.saveConflict && (
                <FileSaveConflictNotice
                  session={session}
                  conflict={session.saveConflict}
                  focusFallbackRef={headerRowRef}
                  handledFocusRequestRef={handledFocusRequestRef}
                  appName={appName}
                />
              )
            ))}
          {!suppressStatusChrome && (
            <FileExternalChangeNotice
              session={session}
              focusFallbackRef={headerRowRef}
              appName={appName}
            />
          )}
          {!suppressStatusChrome && (
            <FileCombinableChangeNotice session={session} appName={appName} />
          )}
          {!suppressStatusChrome && combinedSave && (
            <FileCombinedSaveNotice
              confirmation={combinedSave}
              focusFallbackRef={headerRowRef}
            />
          )}
          {(transientHintVisible || persistentHtmlHint) && (
            <FileReadOnlyHint
              renderedName={renderedName}
              rawLabel={rawLabel}
              persistent={persistentHtmlHint}
              onSwitch={switchToRawFromHint}
              onDismiss={dismissHint}
            />
          )}
          {showTruncationBanner && (
            <Surface variant="section" boundary="bottom">
              <div className="px-3 py-2">
                <Notice
                  intent="attention"
                  role="none"
                >{`File too large to edit. Showing the first ${formatByteBudget(previewByteBudget)}.`}</Notice>
              </div>
            </Surface>
          )}
          {notebookNotice !== null && (
            <Surface
              variant="section"
              boundary="bottom"
              data-testid="file-notebook-notice"
            >
              {preview.truncated ? (
                <div className="px-3 py-2">
                  <Notice intent="attention" role="none">
                    {notebookNotice}
                  </Notice>
                </div>
              ) : (
                <div className="px-4 py-2 text-xs fg-secondary">
                  {notebookNotice}
                </div>
              )}
            </Surface>
          )}
        </>
      }
    >
      {body}
    </FilePreviewSearch>
  );
}
