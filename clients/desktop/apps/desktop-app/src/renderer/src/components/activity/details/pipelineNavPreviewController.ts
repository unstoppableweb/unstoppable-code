export const PIPELINE_NAV_PREVIEW_UNKNOWN_LEAVE_RECHECK_MS = 120;

export const PIPELINE_NAV_PREVIEW_SCOPE_ATTRIBUTE =
  'data-pipeline-nav-preview-scope';

export interface PipelineNavPreviewSnapshot {
  readonly previewOpen: boolean;
}

export interface PipelineNavPreviewControllerOptions {
  isExpanded: () => boolean;
  setExpanded: (expanded: boolean) => void;
  scopeId?: string;
  isFocusVisible?: (element: Element) => boolean;
}

const CLOSED: PipelineNavPreviewSnapshot = Object.freeze({
  previewOpen: false,
});
const OPEN: PipelineNavPreviewSnapshot = Object.freeze({ previewOpen: true });

const OPEN_MENU_SELECTOR = '[aria-haspopup][aria-expanded="true"]';

function defaultIsFocusVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

function isNode(value: EventTarget | null): value is Node {
  return (
    value !== null &&
    typeof value === 'object' &&
    'nodeType' in value &&
    typeof value.nodeType === 'number'
  );
}

export class PipelineNavPreviewController {
  private snapshot: PipelineNavPreviewSnapshot = CLOSED;
  private readonly listeners = new Set<() => void>();
  private enabled = true;
  private pointerInTrigger = false;
  private pointerInOverlay = false;
  private suppressHoverUntilLeave = false;
  private suppressFocusOpen = false;
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private menuObserver: MutationObserver | null = null;
  private triggerElement: HTMLElement | null = null;
  private toggleElement: HTMLElement | null = null;
  private overlayElement: HTMLElement | null = null;
  private contentElement: HTMLElement | null = null;
  private readonly isFocusVisible: (element: Element) => boolean;

  constructor(private readonly options: PipelineNavPreviewControllerOptions) {
    this.isFocusVisible = options.isFocusVisible ?? defaultIsFocusVisible;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): PipelineNavPreviewSnapshot => this.snapshot;

  get previewOpen(): boolean {
    return this.snapshot.previewOpen;
  }

  readonly setTriggerElement = (element: HTMLElement | null): void => {
    this.triggerElement = element;
  };

  readonly setToggleElement = (element: HTMLElement | null): void => {
    this.toggleElement = element;
  };

  readonly setOverlayElement = (element: HTMLElement | null): void => {
    this.overlayElement = element;
    if (element === null) this.pointerInOverlay = false;
  };

  readonly setContentElement = (element: HTMLElement | null): void => {
    this.contentElement = element;
  };

  readonly toggleClick = (): void => {
    if (this.options.isExpanded()) {
      this.suppressHoverUntilLeave = this.pointerInTrigger;
      this.close();
      this.options.setExpanded(false);
      return;
    }
    this.options.setExpanded(true);
    this.close();
  };

  readonly pointerEnterTrigger = (): void => {
    this.pointerInTrigger = true;
    this.cancelPendingClose();
    if (this.suppressHoverUntilLeave) return;
    this.open();
  };

  readonly pointerEnterOverlay = (): void => {
    this.pointerInOverlay = true;
    this.cancelPendingClose();
  };

  readonly pointerLeave = (
    from: 'trigger' | 'overlay',
    relatedTarget: EventTarget | null,
  ): void => {
    if (from === 'trigger') {
      this.pointerInTrigger = false;
      this.suppressHoverUntilLeave = false;
    } else {
      this.pointerInOverlay = false;
    }
    if (this.isInsidePreviewSurfaces(relatedTarget)) return;
    this.requestClose({ unknownDestination: relatedTarget === null });
  };

  readonly focusTrigger = (target: EventTarget | null): void => {
    if (this.suppressFocusOpen) return;
    if (!(target instanceof Element) || !this.isFocusVisible(target)) return;
    this.open();
  };

  readonly focusLeave = (relatedTarget: EventTarget | null): void => {
    if (this.isInsidePreviewSurfaces(relatedTarget)) return;
    this.requestClose({ unknownDestination: false, focusDeparted: true });
  };

  readonly navigate = (): void => {
    if (!this.snapshot.previewOpen) return;
    const focusWasInside = this.containsActiveElement(this.overlayElement);
    this.close();
    if (focusWasInside) this.focusContent();
  };

  readonly escape = (): boolean => {
    if (!this.snapshot.previewOpen) return false;
    this.suppressHoverUntilLeave = this.pointerInTrigger;
    this.close();
    const toggle = this.toggleElement;
    if (toggle !== null) {
      this.suppressFocusOpen = true;
      try {
        toggle.focus();
      } finally {
        this.suppressFocusOpen = false;
      }
    }
    return true;
  };

  readonly focusFirstPreviewItem = (): boolean => {
    if (!this.snapshot.previewOpen) return false;
    const first = this.firstFocusableInOverlay();
    if (first === null) return false;
    first.focus();
    return true;
  };

  isFirstPreviewItem(element: EventTarget | null): boolean {
    return element !== null && element === this.firstFocusableInOverlay();
  }

  readonly focusToggle = (): void => {
    const toggle = this.toggleElement;
    if (toggle === null) return;
    this.suppressFocusOpen = true;
    try {
      toggle.focus();
    } finally {
      this.suppressFocusOpen = false;
    }
  };

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) this.dismiss();
  }

  readonly dismiss = (): void => {
    this.pointerInTrigger = false;
    this.pointerInOverlay = false;
    this.suppressHoverUntilLeave = false;
    this.close();
  };

  dispose(): void {
    this.dismiss();
    this.listeners.clear();
  }

  hasPendingWork(): boolean {
    return this.recheckTimer !== null || this.menuObserver !== null;
  }

  private emit(next: PipelineNavPreviewSnapshot): void {
    if (this.snapshot === next) return;
    this.snapshot = next;
    for (const listener of Array.from(this.listeners)) listener();
  }

  private open(): void {
    if (!this.enabled || this.options.isExpanded()) return;
    this.emit(OPEN);
  }

  private close(): void {
    this.cancelPendingClose();
    this.emit(CLOSED);
  }

  private cancelPendingClose(): void {
    if (this.recheckTimer !== null) {
      clearTimeout(this.recheckTimer);
      this.recheckTimer = null;
    }
    if (this.menuObserver !== null) {
      this.menuObserver.disconnect();
      this.menuObserver = null;
    }
  }

  private requestClose(options: {
    unknownDestination: boolean;
    focusDeparted?: boolean;
  }): void {
    if (!this.snapshot.previewOpen) return;
    if (this.pointerInTrigger || this.pointerInOverlay) return;
    if (options.focusDeparted !== true && this.keyboardFocusInside()) return;
    if (this.menuOpenInside()) {
      this.deferUntilMenuCloses();
      return;
    }
    if (options.unknownDestination) {
      this.cancelPendingClose();
      this.recheckTimer = setTimeout((): void => {
        this.recheckTimer = null;
        if (this.pointerInTrigger || this.pointerInOverlay) return;
        if (this.keyboardFocusInside()) return;
        if (this.menuOpenInside()) {
          this.deferUntilMenuCloses();
          return;
        }
        this.close();
      }, PIPELINE_NAV_PREVIEW_UNKNOWN_LEAVE_RECHECK_MS);
      return;
    }
    this.close();
  }

  private deferUntilMenuCloses(): void {
    const overlay = this.overlayElement;
    const View = overlay?.ownerDocument.defaultView;
    if (
      overlay === null ||
      View === null ||
      View === undefined ||
      typeof View.MutationObserver !== 'function'
    ) {
      return;
    }
    this.cancelPendingClose();
    this.menuObserver = new View.MutationObserver((): void => {
      if (this.menuOpenInside()) return;
      this.menuObserver?.disconnect();
      this.menuObserver = null;
      this.requestClose({ unknownDestination: false });
    });
    this.menuObserver.observe(overlay, {
      attributes: true,
      attributeFilter: ['aria-expanded'],
      subtree: true,
    });
  }

  private menuOpenInside(): boolean {
    return this.overlayElement?.querySelector(OPEN_MENU_SELECTOR) != null;
  }

  private isInsidePreviewSurfaces(target: EventTarget | null): boolean {
    if (!isNode(target)) return false;
    if (this.triggerElement?.contains(target) === true) return true;
    if (this.overlayElement?.contains(target) === true) return true;
    const scopeId = this.options.scopeId;
    const ownerDocument = target.ownerDocument;
    if (scopeId === undefined || ownerDocument === null) return false;
    return Array.from(
      ownerDocument.querySelectorAll(
        `[${PIPELINE_NAV_PREVIEW_SCOPE_ATTRIBUTE}="${escapeAttributeValue(scopeId)}"]`,
      ),
    ).some((scoped) => scoped.contains(target));
  }

  private activeElement(): Element | null {
    const doc =
      this.overlayElement?.ownerDocument ??
      this.triggerElement?.ownerDocument ??
      null;
    return doc?.activeElement ?? null;
  }

  private containsActiveElement(container: HTMLElement | null): boolean {
    const active = this.activeElement();
    return container !== null && active !== null && container.contains(active);
  }

  private keyboardFocusInside(): boolean {
    const active = this.activeElement();
    if (active === null) return false;
    const inside =
      this.triggerElement?.contains(active) === true ||
      this.overlayElement?.contains(active) === true;
    return inside && this.isFocusVisible(active);
  }

  private firstFocusableInOverlay(): HTMLElement | null {
    return (
      this.overlayElement?.querySelector<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? null
    );
  }

  private focusContent(): void {
    this.contentElement?.focus({ preventScroll: true });
  }
}

function escapeAttributeValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}
