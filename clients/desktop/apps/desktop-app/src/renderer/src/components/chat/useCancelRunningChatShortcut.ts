import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { create } from 'zustand';
import {
  hasClosestMethod,
  isBrowserSurfaceTarget,
  isNodeTarget,
  isTerminalTarget,
  readTargetOwnerDocument,
} from '@/lib/keyboardShortcuts';
import { hasEscapeEnabledOverlay } from '@canopy/ui-shared/components';
import { isMenuOpen } from '@canopy/ui-shared/lib/menu-open-body-flag';

const ESCAPE_KEYS = new Set(['Escape', 'Esc']);

export const CANCEL_SHORTCUT_CONFIRM_WINDOW_MS = 3000;
const CANCEL_SHORTCUT_OWNER_HANDOFF_GRACE_MS = 250;

let sharedDisarmTimer: ReturnType<typeof setTimeout> | null = null;
const pendingDisabledClearTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

interface CancelShortcutConfirmationState {
  armedChatKey: string | null;
  setArmedChatKey: (chatKey: string | null) => void;
}

export const useCancelShortcutConfirmationStore =
  create<CancelShortcutConfirmationState>((set) => ({
    armedChatKey: null,
    setArmedChatKey: (chatKey): void => set({ armedChatKey: chatKey }),
  }));

function clearSharedConfirmation(expectedChatKey?: string): void {
  const confirmationStore = useCancelShortcutConfirmationStore.getState();
  if (
    expectedChatKey !== undefined &&
    confirmationStore.armedChatKey !== expectedChatKey
  ) {
    return;
  }
  if (sharedDisarmTimer !== null) {
    clearTimeout(sharedDisarmTimer);
    sharedDisarmTimer = null;
  }
  if (confirmationStore.armedChatKey !== null) {
    confirmationStore.setArmedChatKey(null);
  }
}

function armSharedConfirmation(chatKey: string): void {
  clearSharedConfirmation();
  useCancelShortcutConfirmationStore.getState().setArmedChatKey(chatKey);
  sharedDisarmTimer = setTimeout(() => {
    sharedDisarmTimer = null;
    const confirmationStore = useCancelShortcutConfirmationStore.getState();
    if (confirmationStore.armedChatKey === chatKey) {
      confirmationStore.setArmedChatKey(null);
    }
  }, CANCEL_SHORTCUT_CONFIRM_WINDOW_MS);
}

function cancelPendingDisabledClear(chatKey: string): void {
  const timer = pendingDisabledClearTimers.get(chatKey);
  if (timer === undefined) return;
  clearTimeout(timer);
  pendingDisabledClearTimers.delete(chatKey);
}

function schedulePendingDisabledClear(
  chatKey: string,
  onClear: () => void,
): void {
  cancelPendingDisabledClear(chatKey);
  const timer = setTimeout(() => {
    if (pendingDisabledClearTimers.get(chatKey) !== timer) return;
    pendingDisabledClearTimers.delete(chatKey);
    clearSharedConfirmation(chatKey);
    onClear();
  }, CANCEL_SHORTCUT_OWNER_HANDOFF_GRACE_MS);
  pendingDisabledClearTimers.set(chatKey, timer);
}

function targetIsInsideShortcutBlockingUi(target: EventTarget | null): boolean {
  if (!hasClosestMethod(target)) {
    return false;
  }

  if (isTerminalTarget(target) || isBrowserSurfaceTarget(target)) {
    return true;
  }

  return Boolean(
    target.closest(
      '[role="dialog"], [aria-modal="true"], [data-chat-cancel-shortcut-ignore]',
    ),
  );
}

function isUnscopedTarget(
  target: EventTarget | null,
  shortcutDocument: Document,
): boolean {
  return (
    target === null ||
    target === shortcutDocument ||
    target === shortcutDocument.body ||
    target === shortcutDocument.documentElement
  );
}

function isRenderedRoot(root: HTMLElement): boolean {
  if (!root.isConnected) return false;
  let node: HTMLElement | null = root;
  while (node !== null) {
    if (typeof node.checkVisibility !== 'function') return true;
    const display =
      node.ownerDocument.defaultView?.getComputedStyle(node).display;
    if (display !== 'contents') return node.checkVisibility();
    node = node.parentElement;
  }
  return false;
}

export function hasOpenModalDialogAbove(
  doc: Document,
  targetRoot: Element | null,
): boolean {
  for (const modal of Array.from(
    doc.querySelectorAll<HTMLElement>('[aria-modal="true"]'),
  )) {
    if (!modal.isConnected || modal.matches('dialog:not([open])')) continue;
    if (targetRoot && modal.contains(targetRoot)) continue;
    const containedOverlay = modal.closest(
      '[data-canopy-overlay-containment="parent"]',
    );
    const pane = containedOverlay?.parentElement;
    if (targetRoot && pane && !pane.contains(targetRoot)) continue;
    if (typeof modal.checkVisibility !== 'function') return true;
    if (modal.checkVisibility({ visibilityProperty: true })) return true;
  }
  return false;
}

export function shouldHandleCancelRunningChatShortcut(
  event: KeyboardEvent,
  shortcutDocument: Document = document,
  targetRoot: Element | null = null,
): boolean {
  if (!ESCAPE_KEYS.has(event.key)) {
    return false;
  }

  if (
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return false;
  }

  const eventDocument =
    readTargetOwnerDocument(event.target) ?? shortcutDocument;
  if (hasEscapeEnabledOverlay(eventDocument)) {
    return false;
  }

  if (isMenuOpen(eventDocument)) {
    return false;
  }

  if (hasOpenModalDialogAbove(eventDocument, targetRoot)) {
    return false;
  }

  return !targetIsInsideShortcutBlockingUi(event.target);
}

export function useCancelRunningChatShortcut({
  enabled,
  active = true,
  onCancel,
  chatKey,
  ownerDocument,
  targetRootRef,
}: {
  enabled: boolean;
  active?: boolean;
  onCancel: () => void | Promise<void>;
  chatKey?: string | null;
  ownerDocument?: Document;
  targetRootRef?: RefObject<HTMLElement | null>;
}): { armed: boolean } {
  const [localArmed, setLocalArmed] = useState(false);
  const sharedArmed = useCancelShortcutConfirmationStore(
    (state) =>
      chatKey !== null &&
      chatKey !== undefined &&
      state.armedChatKey === chatKey,
  );
  const armedRef = useRef(false);
  const disarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enabledRef = useRef(enabled);
  const activeRef = useRef(active);
  const onCancelRef = useRef(onCancel);
  const chatKeyRef = useRef(chatKey);
  const cancellableChatKeyRef = useRef<string | null>(
    enabled ? (chatKey ?? null) : null,
  );
  enabledRef.current = enabled;
  activeRef.current = active;
  onCancelRef.current = onCancel;
  chatKeyRef.current = chatKey;

  const disarmLocal = useCallback((): void => {
    if (disarmTimerRef.current !== null) {
      clearTimeout(disarmTimerRef.current);
      disarmTimerRef.current = null;
    }
    if (!armedRef.current) return;
    armedRef.current = false;
    setLocalArmed(false);
  }, []);

  useLayoutEffect(() => {
    const previousChatKey = cancellableChatKeyRef.current;
    if (!enabled) {
      disarmLocal();
      if (previousChatKey !== null) {
        schedulePendingDisabledClear(previousChatKey, () => {
          if (cancellableChatKeyRef.current === previousChatKey) {
            cancellableChatKeyRef.current = null;
          }
        });
      }
      return;
    }

    const currentChatKey = chatKey ?? null;
    if (previousChatKey !== null) {
      cancelPendingDisabledClear(previousChatKey);
    }
    if (currentChatKey !== null) {
      cancelPendingDisabledClear(currentChatKey);
    }
    if (currentChatKey === null || currentChatKey === previousChatKey) return;
    if (previousChatKey !== null) {
      clearSharedConfirmation(previousChatKey);
    }
    cancellableChatKeyRef.current = currentChatKey;
  }, [enabled, chatKey, disarmLocal]);

  useLayoutEffect(() => {
    let listenerActive = true;
    const shortcutDocument = ownerDocument ?? document;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!listenerActive) return;
      if (targetRootRef !== undefined) {
        const targetRoot = targetRootRef.current;
        if (targetRoot === null) return;
        if (isUnscopedTarget(event.target, shortcutDocument)) {
          if (
            !isRenderedRoot(targetRoot) ||
            !isUnscopedTarget(shortcutDocument.activeElement, shortcutDocument)
          ) {
            return;
          }
        } else if (
          !isNodeTarget(event.target) ||
          !targetRoot.contains(event.target)
        ) {
          return;
        }
      }
      const shouldHandle = shouldHandleCancelRunningChatShortcut(
        event,
        shortcutDocument,
        targetRootRef?.current ?? null,
      );
      const pendingChatKey =
        chatKeyRef.current ?? cancellableChatKeyRef.current;
      const withinEnabledHandoffGrace =
        pendingChatKey !== null &&
        pendingChatKey !== undefined &&
        pendingDisabledClearTimers.has(pendingChatKey);
      if (
        (!enabledRef.current && !withinEnabledHandoffGrace) ||
        !activeRef.current ||
        !shouldHandle
      ) {
        return;
      }

      event.preventDefault();
      const currentChatKey =
        chatKeyRef.current ?? cancellableChatKeyRef.current;

      if (currentChatKey !== null && currentChatKey !== undefined) {
        if (
          useCancelShortcutConfirmationStore.getState().armedChatKey ===
          currentChatKey
        ) {
          clearSharedConfirmation(currentChatKey);
          void onCancelRef.current();
          return;
        }

        armSharedConfirmation(currentChatKey);
        return;
      }

      if (armedRef.current) {
        disarmLocal();
        void onCancelRef.current();
        return;
      }

      armedRef.current = true;
      setLocalArmed(true);
      disarmTimerRef.current = setTimeout(() => {
        disarmTimerRef.current = null;
        disarmLocal();
      }, CANCEL_SHORTCUT_CONFIRM_WINDOW_MS);
    };

    shortcutDocument.addEventListener('keydown', handleKeyDown, {
      capture: true,
    });
    return (): void => {
      listenerActive = false;
      const listenerRemovalDelay =
        chatKeyRef.current === null && cancellableChatKeyRef.current === null
          ? 0
          : CANCEL_SHORTCUT_OWNER_HANDOFF_GRACE_MS;
      setTimeout(() => {
        shortcutDocument.removeEventListener('keydown', handleKeyDown, {
          capture: true,
        });
      }, listenerRemovalDelay);
      disarmLocal();
    };
  }, [disarmLocal, ownerDocument, targetRootRef]);

  return {
    armed: chatKey !== null && chatKey !== undefined ? sharedArmed : localArmed,
  };
}
