import { isMacPlatform } from '@canopy/ui-shared/lib/shortcut-platform';
import { PANEL_CONTENT_HOST_ATTRIBUTE } from '@canopy/ui-shared/panels';

export { isMacPlatform };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ClosestCapableTarget {
  closest: (selector: string) => unknown;
}

interface OwnerDocumentCapableTarget {
  ownerDocument: Document;
}

export function hasClosestMethod(
  value: unknown,
): value is ClosestCapableTarget {
  return isRecord(value) && typeof value.closest === 'function';
}

function hasOwnerDocument(value: unknown): value is OwnerDocumentCapableTarget {
  return isRecord(value) && isRecord(value.ownerDocument);
}

export function readTargetOwnerDocument(
  value: EventTarget | null,
): Document | null {
  return hasOwnerDocument(value) ? value.ownerDocument : null;
}

export interface ShortcutEventLike {
  altKey: boolean;
  code?: string;
  ctrlKey: boolean;
  isComposing: boolean;
  key: string;
  metaKey: boolean;
  shiftKey: boolean;
}

export function isShortcutEvent(
  event: ShortcutEventLike,
  key: string,
  opts?: { shift?: boolean; alt?: boolean },
): boolean {
  if (event.isComposing) {
    return false;
  }

  const expectsAlt = opts?.alt === true;
  if (event.altKey !== expectsAlt) {
    return false;
  }

  const expectsShift = opts?.shift === true;
  if (event.shiftKey !== expectsShift) {
    return false;
  }

  const normalizedKey = event.key.toLowerCase();
  if (normalizedKey !== key.toLowerCase()) {
    return false;
  }

  return isMacPlatform()
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export function isDialogTarget(target: EventTarget | null): boolean {
  if (!hasClosestMethod(target)) {
    return false;
  }

  return target.closest('[role="dialog"], [aria-modal="true"]') !== null;
}

export function isBehindModal(
  target: EventTarget | null,
  ownerDocument: Document,
  actingPanelId: string | null,
): boolean {
  if (isDialogTarget(target)) return true;
  for (const modal of ownerDocument.querySelectorAll('[aria-modal="true"]')) {
    const contained = modal.closest(
      '[data-canopy-overlay-containment="parent"]',
    );
    if (contained === null) return true;
    const host = contained.closest(`[${PANEL_CONTENT_HOST_ATTRIBUTE}]`);
    if (host === null) return true;
    if (host.getAttribute(PANEL_CONTENT_HOST_ATTRIBUTE) === actingPanelId) {
      return true;
    }
  }
  return false;
}
