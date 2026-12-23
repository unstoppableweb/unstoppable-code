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
import {
  supportedAppLink,
  type ChatLinkDefaultAppResult,
} from '@canopy/desktop-shared/lib/default-app-links';

/** A link that didn't open, and why (CAN-6665). */
class LinkNotOpened extends Error {
  constructor(readonly failure: FileLinkFailure) {
    super(failure.kind);
  }
}

/**
 * A cloud chat's link, resolved on the web core for the task's sandbox
 * (CAN-6587): the file it names in the task folder, as the viewer opens a
 * cloud file, or a refusal. It never reaches this computer's file IPC.
 */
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

/**
 * Whether this window may hand a chat's link to this computer's default
 * apps (CAN-10318): a local chat in a window showing this computer. A paired
 * computer's or a cloud task's paths name files somewhere else.
 */
function opensInDefaultApp(
  target: ChatMarkdownFileTarget | null,
): target is ChatMarkdownFileTarget {
  return (
    target !== null &&
    !isPairedComputerId(target.projectId) &&
    !isWebCoreScope(target.worktreeId) &&
    isLocalFileActionAvailable('openChatLinkInDefaultApp')
  );
}

/** What a default-app answer says beside the link, or null once it opened. */
function defaultAppFailure(
  result: ChatLinkDefaultAppResult,
): FileLinkFailure | null {
  switch (result.kind) {
    case 'available':
      return { kind: 'outside' };
    case 'opened':
      return null;
    case 'missing':
    case 'not-allowed':
    case 'no-handler':
    case 'failed':
      return { kind: result.kind };
  }
}

/**
 * Hands a chat link to this computer's default app. Only a person's click
 * reaches it: a launch outside a user gesture is refused here, and main
 * checks the link again before anything opens.
 */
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

/**
 * A supported app link such as `obsidian://open?…` (CAN-10318): a link
 * whose click opens its app, with the target in its tooltip, or says why it
 * didn't. It never navigates this window.
 */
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
            // An app link that didn't open says so as a link, not a file.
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

/** A local path or `file:` URL that names a file anywhere on this computer. */
function isAbsoluteLocalHref(href: string): boolean {
  return /^(?:\/(?!\/)|[a-zA-Z]:[\\/]|file:)/i.test(href);
}

interface ChatMarkdownLinkProps extends ComponentPropsWithoutRef<'a'> {
  originChatTabId?: string;
  onWebLinkClick?: ComponentPropsWithoutRef<'a'>['onClick'];
}

export function ChatMarkdownLink({
  href,
  children,
  originChatTabId,
  onWebLinkClick,
}: ChatMarkdownLinkProps): JSX.Element {
  const target = useContext(ChatMarkdownFileTargetContext);
  const [error, setError] = useState<FileLinkFailure | null>(null);
  const [opening, setOpening] = useState(false);
  const [openingDefaultApp, setOpeningDefaultApp] = useState(false);
  const openRequestRef = useRef(0);
  const targetSettledRef = useRef(false);
  useEffect(() => {
    // A new target supersedes an open still in flight. Mounting and
    // unmounting do not: a transcript can remount its links around a click,
    // and that click must still open its file, even if its chat is left
    // meanwhile. Each mounted link has its own counter; a newer click in the
    // same chat supersedes this one through beginTranscriptOpen.
    if (targetSettledRef.current) openRequestRef.current += 1;
    targetSettledRef.current = true;
    setOpening(false);
    setOpeningDefaultApp(false);
    setError(null);
  }, [href, target?.projectId, target?.worktreeId, originChatTabId]);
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
      // Keyed by link and chat, so a reason never outlives its link.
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
  // Local file links resolve through the scope's file roots, so they stay
  // active in read-only scopes too. Remote images are not gated anywhere; they
  // load as in any chat (CAN-4785).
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

  const open = async (): Promise<void> => {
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
      // URL resolution otherwise mistakes a Windows drive for a URI scheme.
      const resolverHref = /^[a-zA-Z]:[\\/]/.test(fileHref)
        ? `/${fileHref.replace(/\\/g, '/')}`
        : fileHref;
      const absolute =
        /^\/(?!\/)/.test(fileHref) || /^[a-zA-Z]:[\\/]/.test(fileHref);
      const roots = absolute
        ? []
        : (await window.api.getFileTreeRoots(target)).roots;
      if (!isCurrent()) return;
      // A relative path in a multi-repo workspace must resolve unambiguously.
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
        // Not in the chat's folder, so the viewer can't show it. Say whether
        // it could open in its default app; nothing launches until the
        // person asks with Open in default app (CAN-10318).
        const checked = await window.api.openChatLinkInDefaultApp({
          href: fileHref,
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          intent: 'check',
        });
        if (isCurrent()) setError(defaultAppFailure(checked));
        return;
      }
      if (unique.size !== 1)
        throw new Error('File target is unavailable or ambiguous');
      const resolved = Array.from(unique.values())[0];
      // A linked page opens rendered in the browser beside the chat. A link
      // to one of its lines is about the source, so that keeps the viewer.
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
      // The store picks the view: a remembered choice, else the file kind's
      // default, unless the file is already open elsewhere.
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
            : // Only a sleeping sandbox's saved copies can share a name, and
              // the refusal says what to do (CAN-6587).
              isAmbiguousDeliverable(cause) &&
                cause instanceof CoreCoworkRequestError
              ? { kind: 'not-awake', message: cause.payload.message }
              : { kind: 'failed' },
        );
    } finally {
      // A superseded link remains mounted and can be tried again.
      if (isMountedRequest()) setOpening(false);
    }
  };
  const openInDefaultApp = (): void => {
    const requestRevision = openRequestRef.current;
    setOpeningDefaultApp(true);
    void openLinkInDefaultApp(target, fileHref)
      .then(
        (failure) => failure,
        (): FileLinkFailure => ({ kind: 'failed' }),
      )
      .then((failure) => {
        // A newer click on the link owns the message; the button is free
        // again either way.
        setOpeningDefaultApp(false);
        if (requestRevision === openRequestRef.current) setError(failure);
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
