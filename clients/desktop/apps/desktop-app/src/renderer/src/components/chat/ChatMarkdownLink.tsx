import {
  TextLink,
  Tooltip,
  TranscriptFileLink,
} from '@canopy/ui-shared/components';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
} from 'react';
import { parseFileLinkLineSuffix } from '@canopy/ui-shared/lib/file-link-line-suffix';
import { useChatStore } from '@/stores/chatStore';
import { useAgentFilePresentationStore } from '@/stores/agentFilePresentationStore';
import { requestFilePanelPlacementBesideChat } from '@/lib/panels/chat-panel-sync';
import {
  isBrowserRenderedFile,
  openFileInBrowserPanel,
} from '@/lib/openFileInBrowserPanel';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { openChatWebLink } from './chat-message-link-actions';
import {
  ChatMarkdownFileTargetContext,
  type ChatMarkdownFileTarget,
} from './chat-markdown-file-target';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import {
  classifyFileLinkRefusal,
  FileLinkStatus,
  type FileLinkFailure,
} from '@canopy/ui-app/file-link-status';
import { isWebCoreScope, webCoreFilePath } from '@/lib/chat-authority';
import { isAmbiguousDeliverable } from '@/lib/files/saved-deliverables';
import { chatIdOf } from '@/lib/files/web-core-file-source';
import { scopedFileOperationsFor } from '@/lib/files/workspace-file-source';
import { isLocalFileActionAvailable } from '@/lib/file-reveal';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';
import {
  supportedAppLink,
  type ChatLinkDefaultAppResult,
} from '@canopy/desktop-shared/lib/default-app-links';

class LinkNotOpened extends Error {
  constructor(readonly failure: FileLinkFailure) {
    super(failure.kind);
  }
}

async function resolveCloudFileLink(
  target: { readonly projectId: string; readonly worktreeId: string },
  href: string,
  operations: NonNullable<ReturnType<typeof scopedFileOperationsFor>>,
): Promise<{ readonly absolutePath: string; readonly filename: string }> {
  let resolved;
  try {
    resolved = await operations['file.resolveLink']({ ...target, href });
  } catch (error) {
    if (error instanceof CoreCoworkRequestError) {
      const failure = classifyFileLinkRefusal(error.payload);
      if (failure.kind !== 'failed') throw new LinkNotOpened(failure);
    }
    throw error;
  }
  if (resolved === null) throw new LinkNotOpened({ kind: 'refused' });
  return {
    absolutePath: webCoreFilePath({
      chatId: chatIdOf(target.worktreeId),
      fileRootId: resolved.fileRootLocalId,
      relativePath: resolved.relativePath,
    }),
    filename: resolved.relativePath.split('/').pop() ?? resolved.relativePath,
  };
}

function hasLocalFileAction(
  target: ChatMarkdownFileTarget | null,
  action: Parameters<typeof isLocalFileActionAvailable>[0],
): target is ChatMarkdownFileTarget {
  return (
    target !== null &&
    !isPairedComputerId(target.projectId) &&
    !isWebCoreScope(target.worktreeId) &&
    isLocalFileActionAvailable(action)
  );
}

function opensInDefaultApp(
  target: ChatMarkdownFileTarget | null,
): target is ChatMarkdownFileTarget {
  return hasLocalFileAction(target, 'openChatLinkInDefaultApp');
}

function isUserActivationActive(): boolean {
  return 'userActivation' in navigator && navigator.userActivation.isActive;
}

function defaultAppFailure(
  result: ChatLinkDefaultAppResult,
): FileLinkFailure | null {
  switch (result.kind) {
    case 'available':
      return { kind: 'outside' };
    case 'folder':
      return { kind: 'outside-folder' };
    case 'opened':
    case 'cancelled':
      return null;
    case 'missing':
    case 'not-allowed':
    case 'no-handler':
    case 'failed':
      return { kind: result.kind };
  }
}

async function openLinkInDefaultApp(
  target: ChatMarkdownFileTarget,
  href: string,
): Promise<FileLinkFailure | null> {
  if (!navigator.userActivation.isActive) return { kind: 'failed' };
  return defaultAppFailure(
    await window.api.openChatLinkInDefaultApp({
      href,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      intent: 'open',
    }),
  );
}

async function revealLinkedFolder(
  target: ChatMarkdownFileTarget,
  href: string,
): Promise<FileLinkFailure | null> {
  return defaultAppFailure(
    await window.api.openChatLinkInDefaultApp({
      href,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      intent: 'open',
      expectedKind: 'folder',
    }),
  );
}

function ChatAppLink({
  href,
  target,
  children,
}: {
  readonly href: string;
  readonly target: ChatMarkdownFileTarget;
  readonly children: ComponentPropsWithoutRef<'a'>['children'];
}): JSX.Element {
  const [failure, setFailure] = useState<FileLinkFailure | null>(null);
  const [opening, setOpening] = useState(false);
  return (
    <FileLinkStatus failure={failure}>
      <Tooltip
        label={href}
        delay="long"
        inline
        contentClassName="max-w-96 break-all"
        replayBlock
      >
        <TextLink
          href={href}
          variant="inline"
          data-testid="chat-app-link"
          aria-busy={opening || undefined}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (opening) return;
            setOpening(true);
            setFailure(null);
            const asLink = (failure: FileLinkFailure | null): void =>
              setFailure(
                failure === null || failure.kind === 'no-handler'
                  ? failure
                  : { kind: 'link-failed' },
              );
            void openLinkInDefaultApp(target, href)
              .then(asLink, () => asLink({ kind: 'failed' }))
              .finally(() => setOpening(false));
          }}
          onAuxClick={(event) => event.preventDefault()}
        >
          {children}
        </TextLink>
      </Tooltip>
    </FileLinkStatus>
  );
}

function isAbsoluteLocalHref(href: string): boolean {
  return /^(?:\/(?!\/)|[a-zA-Z]:[\\/]|file:)/i.test(href);
}

const mountedLinkCounts = new Map<string, number>();

function registerMountedLink(key: string): () => void {
  mountedLinkCounts.set(key, (mountedLinkCounts.get(key) ?? 0) + 1);
  return () => {
    const remaining = (mountedLinkCounts.get(key) ?? 0) - 1;
    if (remaining > 0) mountedLinkCounts.set(key, remaining);
    else mountedLinkCounts.delete(key);
  };
}

interface ChatMarkdownLinkProps extends ComponentPropsWithoutRef<'a'> {
  originChatTabId?: string;
  onWebLinkClick?: ComponentPropsWithoutRef<'a'>['onClick'];
}

export function ChatMarkdownLink({
  href,
  children,
  originChatTabId,
  onWebLinkClick = openChatWebLink,
}: ChatMarkdownLinkProps): JSX.Element {
  const target = useContext(ChatMarkdownFileTargetContext);
  const [error, setError] = useState<FileLinkFailure | null>(null);
  const [opening, setOpening] = useState(false);
  const [openingDefaultApp, setOpeningDefaultApp] = useState(false);
  const openRequestRef = useRef(0);
  const targetSettledRef = useRef(false);
  const pendingFolderRef = useRef<number | null>(null);
  const linkKey = JSON.stringify([
    target?.projectId,
    target?.worktreeId,
    originChatTabId,
    href,
  ]);
  useEffect(() => {
    pendingFolderRef.current = null;
    if (targetSettledRef.current) openRequestRef.current += 1;
    targetSettledRef.current = true;
    setOpening(false);
    setOpeningDefaultApp(false);
    setError(null);
    return registerMountedLink(linkKey);
  }, [linkKey]);
  if (typeof href !== 'string') return <span>{children}</span>;
  if (/^(https?:|mailto:)/i.test(href))
    return (
      <TextLink
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        variant="inline"
        onClick={/^https?:/i.test(href) ? onWebLinkClick : undefined}
      >
        {children}
      </TextLink>
    );
  const appLink = supportedAppLink(href);
  if (appLink !== null)
    return opensInDefaultApp(target) ? (
      <ChatAppLink
        key={`${target.projectId}/${target.worktreeId}/${appLink}`}
        href={appLink}
        target={target}
      >
        {children}
      </ChatAppLink>
    ) : (
      <span>{children}</span>
    );
  const { href: fileHref, location } = parseFileLinkLineSuffix(href);
  const isFileUrl = /^file:/i.test(fileHref);
  const isDrivePath = /^[a-zA-Z]:[\\/]/.test(fileHref);
  const slashlessLineLink =
    location !== null &&
    !fileHref.includes(':') &&
    !/^[a-z][a-z0-9+-]*$/i.test(fileHref);
  if (
    !target ||
    isPairedComputerId(target.projectId) ||
    !href ||
    href.startsWith('#') ||
    /^[\\/]{2}/.test(href) ||
    href.split('').some((character) => character.charCodeAt(0) < 32) ||
    (!isDrivePath &&
      !slashlessLineLink &&
      !(isFileUrl && opensInDefaultApp(target)) &&
      /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(href))
  )
    return <span>{children}</span>;

  const releaseFolder = (requestRevision: number): void => {
    if (pendingFolderRef.current === requestRevision)
      pendingFolderRef.current = null;
  };
  const open = async (): Promise<void> => {
    if (pendingFolderRef.current !== null) return;
    const requestRevision = ++openRequestRef.current;
    const isMountedRequest = (): boolean =>
      requestRevision === openRequestRef.current;
    const isLatestTranscriptOpen = useAgentFilePresentationStore
      .getState()
      .beginTranscriptOpen(target, originChatTabId);
    const isCurrent = (): boolean =>
      isMountedRequest() && isLatestTranscriptOpen();
    setOpening(true);
    setError(null);
    try {
      const cloudOperations = scopedFileOperationsFor(target.worktreeId);
      if (cloudOperations !== undefined) {
        const resolved = await resolveCloudFileLink(
          target,
          fileHref,
          cloudOperations,
        );
        if (!isCurrent()) return;
        const tabId = useChatStore.getState().openFileTab(resolved, target);
        if (!tabId) throw new Error('File panel unavailable');
        useAgentFilePresentationStore.getState().present(tabId, location ?? {});
        if (originChatTabId)
          requestFilePanelPlacementBesideChat(tabId, originChatTabId);
        return;
      }
      const resolverHref = /^[a-zA-Z]:[\\/]/.test(fileHref)
        ? `/${fileHref.replace(/\\/g, '/')}`
        : fileHref;
      const absolute =
        /^\/(?!\/)/.test(fileHref) || /^[a-zA-Z]:[\\/]/.test(fileHref);
      const roots = absolute
        ? []
        : (await window.api.getFileTreeRoots(target)).roots;
      if (!isCurrent()) return;
      const bases = absolute
        ? [fileHref]
        : roots.map((root) => `${root.absolutePath}/.chat-link`);
      const matches = await Promise.all(
        bases.map((baseFilePath) =>
          window.api.resolveFileReference({
            ...target,
            baseFilePath,
            href: resolverHref,
          }),
        ),
      );
      if (!isCurrent()) return;
      const unique = new Map(
        matches
          .filter((value) => value !== null)
          .map((value) => [value.absolutePath, value]),
      );
      if (
        unique.size === 0 &&
        isAbsoluteLocalHref(fileHref) &&
        opensInDefaultApp(target)
      ) {
        const checked = await window.api.openChatLinkInDefaultApp({
          href: fileHref,
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          intent: 'check',
        });
        if (!isCurrent()) return;
        if (checked.kind !== 'folder' || !isUserActivationActive()) {
          setError(defaultAppFailure(checked));
          return;
        }
        if (!mountedLinkCounts.has(linkKey)) return;
        pendingFolderRef.current = requestRevision;
        const failure = await revealLinkedFolder(target, fileHref);
        if (isCurrent()) setError(failure);
        return;
      }
      if (unique.size !== 1)
        throw new Error('File target is unavailable or ambiguous');
      const resolved = Array.from(unique.values())[0];
      if (resolved.kind === 'directory') {
        if (!hasLocalFileAction(target, 'showInFinder'))
          throw new LinkNotOpened({ kind: 'not-allowed' });
        if (!mountedLinkCounts.has(linkKey)) return;
        pendingFolderRef.current = requestRevision;
        await window.api.showInFinder({
          absolutePath: resolved.absolutePath,
          projectId: target.projectId,
          worktreeId: target.worktreeId,
        });
        return;
      }
      if (location === null && isBrowserRenderedFile(resolved.filename)) {
        const browserId = await openFileInBrowserPanel(
          target.projectId,
          target.worktreeId,
          resolved.absolutePath,
          originChatTabId ? { originChatTabId } : {},
        );
        if (browserId === null) throw new Error('Browser unavailable');
        return;
      }
      const tabId = useChatStore.getState().openFileTab(resolved, target);
      if (!tabId) throw new Error('File panel unavailable');
      useAgentFilePresentationStore.getState().present(tabId, location ?? {});
      if (originChatTabId)
        requestFilePanelPlacementBesideChat(tabId, originChatTabId);
    } catch (cause) {
      if (isCurrent())
        setError(
          cause instanceof LinkNotOpened
            ? cause.failure
            : isAmbiguousDeliverable(cause) &&
                cause instanceof CoreCoworkRequestError
              ? { kind: 'not-awake', message: cause.payload.message }
              : { kind: 'failed' },
        );
    } finally {
      releaseFolder(requestRevision);
      if (isMountedRequest()) setOpening(false);
    }
  };
  const isFolderRetry = error?.kind === 'outside-folder';
  const openInDefaultApp = (): void => {
    if (pendingFolderRef.current !== null) return;
    const requestRevision = openRequestRef.current;
    if (isFolderRetry) pendingFolderRef.current = requestRevision;
    setOpeningDefaultApp(true);
    void (
      isFolderRetry
        ? revealLinkedFolder(target, fileHref)
        : openLinkInDefaultApp(target, fileHref)
    )
      .then(
        (failure) => failure,
        (): FileLinkFailure => ({ kind: 'failed' }),
      )
      .then((failure) => {
        const isCurrent = requestRevision === openRequestRef.current;
        releaseFolder(requestRevision);
        if (isCurrent || !isFolderRetry) setOpeningDefaultApp(false);
        if (isCurrent) setError(failure);
      });
  };
  return (
    <FileLinkStatus
      failure={error}
      {...(opensInDefaultApp(target)
        ? {
            defaultApp: {
              onOpen: openInDefaultApp,
              opening: openingDefaultApp,
              ...(isFolderRetry
                ? { label: pt(uiText.fileManager.showItem) }
                : {}),
            },
          }
        : {})}
    >
      <TranscriptFileLink
        href={href}
        location={location}
        opening={opening}
        dataTestId="chat-local-file-link"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void open();
        }}
      >
        {children}
      </TranscriptFileLink>
    </FileLinkStatus>
  );
}
