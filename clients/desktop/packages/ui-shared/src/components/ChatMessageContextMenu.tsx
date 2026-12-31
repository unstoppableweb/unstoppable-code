'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { isFocusReturnTarget } from '../lib/focusable';
import {
  copyTextToClipboard,
  DEFAULT_COPIED_DURATION_MS,
} from '../primitives/copy-to-clipboard';
import { MenuStatusRow } from '../primitives/MenuItem';
import { HoverCard } from '../primitives/HoverCard';
import { ErrorBanner } from '../primitives/StatusBlocks';
import { selectionTextWithMathSource } from './markdown-math-copy';
import { TabContextMenu, type TabContextMenuItem } from './TabContextMenu';
import { lookUpMenuLabel } from '../lib/look-up-label';
import { CopyIcon, GlobeIcon, LinkIcon, SearchIcon } from '../icons/AppIcons';

export type ChatMessageClipboardWriter = (
  text: string,
  ownerDocument: Document,
) => Promise<boolean>;

export interface ChatMessageContextMenuTargetProps {
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  tabIndex?: 0;
}

const MessageMenuEnabledContext = createContext(true);

export interface ChatMessageLinkActions {
  openInBrowser?: (url: string) => void;
  openExternal?: (url: string) => void;
}

export const CHAT_MESSAGE_LINK_URL_ATTRIBUTE = 'data-link-url';

export function chatMessageLinkUrlProps(url: string | null | undefined): {
  readonly 'data-link-url'?: string;
} {
  return url ? { [CHAT_MESSAGE_LINK_URL_ATTRIBUTE]: url } : {};
}

const NO_LINK_ACTIONS: ChatMessageLinkActions = {};

const ChatMessageLinkActionsContext =
  createContext<ChatMessageLinkActions>(NO_LINK_ACTIONS);

export function ChatMessageLinkActionsProvider({
  value,
  children,
}: {
  value: ChatMessageLinkActions;
  children?: ReactNode;
}): JSX.Element {
  return (
    <ChatMessageLinkActionsContext.Provider value={value}>
      {children}
    </ChatMessageLinkActionsContext.Provider>
  );
}

export type ChatMessageLookUpSelection = () => void;

const ChatMessageLookUpContext =
  createContext<ChatMessageLookUpSelection | null>(null);

export function ChatMessageLookUpProvider({
  value,
  children,
}: {
  value: ChatMessageLookUpSelection | null;
  children?: ReactNode;
}): JSX.Element {
  return (
    <ChatMessageLookUpContext.Provider value={value}>
      {children}
    </ChatMessageLookUpContext.Provider>
  );
}

export function ChatMessageContextMenuScope({
  enabled,
  children,
}: {
  enabled: boolean;
  children?: ReactNode;
}): JSX.Element {
  return (
    <MessageMenuEnabledContext.Provider value={enabled}>
      {children}
    </MessageMenuEnabledContext.Provider>
  );
}

export interface UseChatMessageContextMenuOptions {
  messageId: string;
  writeText?: ChatMessageClipboardWriter;
  focusable?: boolean;
}

export interface UseChatMessageContextMenuResult {
  targetProps: ChatMessageContextMenuTargetProps | undefined;
  menu: JSX.Element | null;
}

const CONTEXT_MENU_OWNER_SELECTOR =
  'input, textarea, select, .xterm, .monaco-editor, [data-owns-context-menu]';

function isInEditableRegion(element: Element): boolean {
  if (
    'isContentEditable' in element &&
    typeof element.isContentEditable === 'boolean'
  ) {
    return element.isContentEditable;
  }
  let host = element.closest('[contenteditable]');
  while (host) {
    const state = host.getAttribute('contenteditable')?.toLowerCase();
    if (state === 'false') return false;
    if (state === '' || state === 'true' || state === 'plaintext-only') {
      return true;
    }
    host = host.parentElement?.closest('[contenteditable]') ?? null;
  }
  return false;
}

export function chatMessageContextMenuTargetOwnsMenu(
  target: EventTarget | null,
  ownerDocument: Document,
): boolean {
  const view = ownerDocument.defaultView;
  if (!view || !(target instanceof view.Element)) return false;
  return (
    target.closest(CONTEXT_MENU_OWNER_SELECTOR) !== null ||
    isInEditableRegion(target)
  );
}

function httpUrlOrNull(value: string | null): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? url.href
    : null;
}

function linkUrlAt(
  target: EventTarget | null,
  messageElement: HTMLElement,
): string | null {
  const view = messageElement.ownerDocument.defaultView;
  if (!view || !(target instanceof view.Element)) return null;
  const anchor = target.closest('a[href]');
  if (
    anchor instanceof view.HTMLAnchorElement &&
    messageElement.contains(anchor)
  ) {
    return anchor.protocol === 'http:' || anchor.protocol === 'https:'
      ? anchor.href
      : null;
  }
  const declared = target.closest(`[${CHAT_MESSAGE_LINK_URL_ATTRIBUTE}]`);
  if (!declared || !messageElement.contains(declared)) return null;
  return httpUrlOrNull(declared.getAttribute(CHAT_MESSAGE_LINK_URL_ATTRIBUTE));
}

const openMenuByDocument = new WeakMap<Document, OpenMenuToken>();

interface OpenMenuToken {
  readonly close: () => void;
}

interface OpenMenuState {
  readonly token: OpenMenuToken;
  readonly messageId: string;
  readonly ownerDocument: Document;
  readonly x: number;
  readonly y: number;
  readonly selection: string;
  readonly selectionRanges: readonly Range[];
  readonly linkUrl: string | null;
  readonly returnFocusTo: Element | null;
}

interface CopyFeedbackState {
  readonly kind: 'copied' | 'failed';
  readonly operation: number;
  readonly ownerDocument: Document;
  readonly x: number;
  readonly y: number;
}

function capturedSelection(ownerDocument: Document): string {
  const selection = ownerDocument.getSelection();
  if (!selection || selection.isCollapsed) return '';
  return selectionTextWithMathSource(selection);
}

function capturedSelectionRanges(ownerDocument: Document): Range[] {
  const selection = ownerDocument.getSelection();
  if (!selection || selection.isCollapsed) return [];
  const ranges: Range[] = [];
  for (let index = 0; index < selection.rangeCount; index += 1) {
    ranges.push(selection.getRangeAt(index).cloneRange());
  }
  return ranges;
}

function restoreSelection(state: OpenMenuState): void {
  const { ownerDocument, selectionRanges } = state;
  if (selectionRanges.length === 0) return;
  if (
    selectionRanges.some(
      (range) =>
        !range.startContainer.isConnected || !range.endContainer.isConnected,
    )
  ) {
    return;
  }
  const selection = ownerDocument.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  for (const range of selectionRanges) selection.addRange(range);
}

function isKeyboardMenuShortcut(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    event.key === 'ContextMenu' ||
    (event.key === 'F10' && event.shiftKey && !event.altKey && !event.ctrlKey)
  );
}

function anchorPoint(element: HTMLElement): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  const height = view?.innerHeight ?? rect.bottom;
  return {
    x: Math.max(0, rect.left),
    y: Math.min(Math.max(0, rect.top), Math.max(0, height)),
  };
}

export function useChatMessageContextMenu({
  messageId,
  writeText = copyTextToClipboard,
  focusable = true,
}: UseChatMessageContextMenuOptions): UseChatMessageContextMenuResult {
  const enabled = useContext(MessageMenuEnabledContext);
  const [openMenu, setOpenMenu] = useState<OpenMenuState | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState | null>(
    null,
  );
  const copyOperationRef = useRef(0);

  useEffect((): void => {
    setOpenMenu((current) =>
      !enabled || (current && current.messageId !== messageId) ? null : current,
    );
    copyOperationRef.current += 1;
    setCopyFeedback(null);
  }, [messageId, enabled]);

  useEffect(
    (): (() => void) => (): void => {
      copyOperationRef.current += 1;
    },
    [],
  );

  const open = useCallback(
    (
      element: HTMLElement,
      point: { x: number; y: number },
      target: EventTarget | null,
    ): void => {
      const ownerDocument = element.ownerDocument;
      const token: OpenMenuToken = {
        close: (): void => {
          setOpenMenu((current) => (current?.token === token ? null : current));
        },
      };
      openMenuByDocument.get(ownerDocument)?.close();
      openMenuByDocument.set(ownerDocument, token);
      copyOperationRef.current += 1;
      setCopyFeedback(null);
      setOpenMenu({
        token,
        messageId,
        ownerDocument,
        x: point.x,
        y: point.y,
        selection: capturedSelection(ownerDocument),
        selectionRanges: capturedSelectionRanges(ownerDocument),
        linkUrl: linkUrlAt(target, element),
        returnFocusTo: ownerDocument.activeElement,
      });
    },
    [messageId],
  );

  const onContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>): void => {
      if (event.defaultPrevented) return;
      const native = event.nativeEvent;
      if ('pointerType' in native && native.pointerType === 'touch') return;
      const element = event.currentTarget;
      if (
        chatMessageContextMenuTargetOwnsMenu(
          event.target,
          element.ownerDocument,
        )
      ) {
        return;
      }
      event.preventDefault();
      const fromKeyboard = event.clientX === 0 && event.clientY === 0;
      open(
        element,
        fromKeyboard
          ? anchorPoint(element)
          : { x: event.clientX, y: event.clientY },
        fromKeyboard ? element.ownerDocument.activeElement : event.target,
      );
    },
    [open],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.defaultPrevented || !isKeyboardMenuShortcut(event)) return;
      const element = event.currentTarget;
      if (
        chatMessageContextMenuTargetOwnsMenu(
          event.target,
          element.ownerDocument,
        )
      ) {
        return;
      }
      event.preventDefault();
      open(element, anchorPoint(element), element.ownerDocument.activeElement);
    },
    [open],
  );

  useEffect((): (() => void) | undefined => {
    if (!openMenu) return undefined;
    const { ownerDocument, token } = openMenu;
    return (): void => {
      if (openMenuByDocument.get(ownerDocument) === token) {
        openMenuByDocument.delete(ownerDocument);
      }
    };
  }, [openMenu]);

  const closeMenu = useCallback((): void => {
    if (!openMenu) return;
    const { ownerDocument, returnFocusTo } = openMenu;
    const active = ownerDocument.activeElement;
    const focusInMenu =
      active === null ||
      active === ownerDocument.body ||
      active.closest('[data-testid="chat-message-context-menu"]') !== null;
    setOpenMenu(null);
    if (
      focusInMenu &&
      isFocusReturnTarget(returnFocusTo) &&
      returnFocusTo.isConnected
    ) {
      returnFocusTo.focus({ preventScroll: true });
    }
  }, [openMenu]);

  const copy = useCallback(
    (text: string, state: OpenMenuState): void => {
      if (text.length === 0) return;
      copyOperationRef.current += 1;
      const operation = copyOperationRef.current;
      setCopyFeedback(null);
      const settle = (kind: CopyFeedbackState['kind']): void => {
        if (operation !== copyOperationRef.current) return;
        setCopyFeedback({
          kind,
          operation,
          ownerDocument: state.ownerDocument,
          x: state.x,
          y: state.y,
        });
      };
      let write: Promise<boolean>;
      try {
        write = writeText(text, state.ownerDocument);
      } catch {
        settle('failed');
        return;
      }
      write.then(
        (copied) => settle(copied ? 'copied' : 'failed'),
        () => settle('failed'),
      );
    },
    [writeText],
  );

  const dismissCopyFeedback = useCallback((): void => {
    setCopyFeedback(null);
  }, []);

  const targetProps = useMemo(
    (): ChatMessageContextMenuTargetProps | undefined =>
      enabled
        ? { onContextMenu, onKeyDown, ...(focusable ? { tabIndex: 0 } : {}) }
        : undefined,
    [enabled, focusable, onContextMenu, onKeyDown],
  );

  let menu: JSX.Element | null = null;
  if (enabled && openMenu && openMenu.messageId === messageId) {
    menu = (
      <ChatMessageContextMenu
        state={openMenu}
        onCopy={copy}
        onClose={closeMenu}
      />
    );
  } else if (enabled && copyFeedback) {
    menu = (
      <ChatMessageCopyStatus
        key={copyFeedback.operation}
        feedback={copyFeedback}
        onDismiss={dismissCopyFeedback}
      />
    );
  }
  return { targetProps, menu };
}

function stopPropagation(event: SyntheticEvent): void {
  event.stopPropagation();
}

export function ChatMessageContextMenu({
  state,
  onCopy,
  onClose,
}: {
  state: OpenMenuState;
  onCopy: (text: string, state: OpenMenuState) => void;
  onClose: () => void;
}): JSX.Element | null {
  const linkActions = useContext(ChatMessageLinkActionsContext);
  const lookUpSelection = useContext(ChatMessageLookUpContext);

  const items = useMemo((): TabContextMenuItem[] => {
    const { linkUrl } = state;
    const linkItems: TabContextMenuItem[] = [];
    if (linkUrl !== null) {
      const { openInBrowser, openExternal } = linkActions;
      linkItems.push({
        key: 'copy-link',
        label: 'Copy link',
        icon: <LinkIcon />,
        testId: 'chat-message-copy-link',
        onSelect: (): void => onCopy(linkUrl, state),
      });
      if (openInBrowser) {
        linkItems.push({
          key: 'open-in-browser',
          label: 'Open in browser',
          icon: <GlobeIcon />,
          testId: 'chat-message-open-link-in-browser',
          onSelect: (): void => openInBrowser(linkUrl),
        });
      }
      if (openExternal) {
        linkItems.push({
          key: 'open-external',
          label: 'Open in external browser',
          icon: <GlobeIcon />,
          testId: 'chat-message-open-link-external',
          onSelect: (): void => openExternal(linkUrl),
        });
      }
    }
    const copySelection: TabContextMenuItem = {
      key: 'copy-selection',
      label: 'Copy selection',
      icon: <CopyIcon />,
      testId: 'chat-message-copy-selection',
      disabled: state.selection.length === 0,
      onSelect: (): void => onCopy(state.selection, state),
    };
    const lookUpLabel =
      lookUpSelection === null ? null : lookUpMenuLabel(state.selection);
    const lookUpItems: TabContextMenuItem[] =
      lookUpSelection !== null && lookUpLabel !== null
        ? [
            {
              key: 'look-up-selection',
              label: lookUpLabel,
              replayBlockLabel: true,
              icon: <SearchIcon />,
              testId: 'chat-message-look-up-selection',
              onSelect: (): void => {
                restoreSelection(state);
                lookUpSelection();
              },
            },
          ]
        : [];
    return [
      ...linkItems,
      linkItems.length > 0
        ? { ...copySelection, separatorBefore: true }
        : copySelection,
      ...lookUpItems,
    ];
  }, [linkActions, lookUpSelection, onCopy, state]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLSpanElement>): void => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'Tab') {
        onClose();
      }
    },
    [onClose],
  );

  useEffect((): (() => void) => {
    const { ownerDocument } = state;
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      const active = ownerDocument.activeElement;
      if (active?.closest('[data-testid="chat-message-context-menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    ownerDocument.addEventListener('keydown', handleEscape, true);
    return (): void => {
      ownerDocument.removeEventListener('keydown', handleEscape, true);
    };
  }, [state, onClose]);

  return (
    <span
      hidden
      data-chat-message-context-menu-boundary=""
      onClick={stopPropagation}
      onMouseDown={stopPropagation}
      onContextMenu={stopPropagation}
      onKeyDown={handleKeyDown}
    >
      <TabContextMenu
        x={state.x}
        y={state.y}
        items={items}
        onClose={onClose}
        ownerDocument={state.ownerDocument}
        dataTestId="chat-message-context-menu"
        focusOnOpen
      />
    </span>
  );
}

const COPIED_ANNOUNCE_DELAY_MS = 100;

function ChatMessageCopyStatus({
  feedback,
  onDismiss,
}: {
  feedback: CopyFeedbackState;
  onDismiss: () => void;
}): JSX.Element | null {
  const { ownerDocument, kind } = feedback;
  const [announced, setAnnounced] = useState(false);

  useEffect((): (() => void) => {
    const view = ownerDocument.defaultView;
    ownerDocument.addEventListener('mousedown', onDismiss, true);
    ownerDocument.addEventListener('keydown', onDismiss, true);
    view?.addEventListener('resize', onDismiss);
    view?.addEventListener('blur', onDismiss);
    return (): void => {
      ownerDocument.removeEventListener('mousedown', onDismiss, true);
      ownerDocument.removeEventListener('keydown', onDismiss, true);
      view?.removeEventListener('resize', onDismiss);
      view?.removeEventListener('blur', onDismiss);
    };
  }, [ownerDocument, onDismiss]);

  useEffect((): (() => void) | undefined => {
    if (kind !== 'copied') return undefined;
    const announce = setTimeout((): void => {
      setAnnounced(true);
    }, COPIED_ANNOUNCE_DELAY_MS);
    const dismiss = setTimeout(onDismiss, DEFAULT_COPIED_DURATION_MS);
    return (): void => {
      clearTimeout(announce);
      clearTimeout(dismiss);
    };
  }, [kind, onDismiss]);

  const point = { x: feedback.x, y: feedback.y };
  return kind === 'copied' ? (
    <HoverCard
      open
      anchorPoint={point}
      ownerDocument={ownerDocument}
      placement="at-point"
      dataTestId="chat-message-copied"
      elevation="menu"
      surfacePadding="frame"
      surfaceClassName="w-max"
      content={
        <>
          <MenuStatusRow role="presentation" aria-hidden="true">
            Copied
          </MenuStatusRow>
          <span role="status" className="sr-only">
            {announced ? 'Copied' : ''}
          </span>
        </>
      }
    />
  ) : (
    <HoverCard
      open
      anchorPoint={point}
      ownerDocument={ownerDocument}
      placement="at-point"
      dataTestId="chat-message-copy-failed"
      elevation="menu"
      surfacePadding="flush"
      surfaceClassName="w-max"
      content={
        <ErrorBanner
          errorSource="chat-message-copy-status"
          className=""
          error="Couldn't copy to clipboard"
        />
      }
    />
  );
}
