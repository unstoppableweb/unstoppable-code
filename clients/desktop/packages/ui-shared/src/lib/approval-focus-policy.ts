/**
 * When a newly displayed approval card may take keyboard focus (CAN-4997).
 *
 * A card moves focus to its primary action only when nobody is using focus:
 * focus rests on the document body, or in a composer with no draft text that
 * nobody typed in a moment ago (right after a send, the next keys belong to a
 * follow-up, and Enter on the card would answer it). Any
 * other focused element (a terminal, another editor, a sidebar control, the
 * dock's own navigation) keeps focus, and so does an open modal dialog or menu.
 * Missing evidence is not permission: a null active element or an unmounted
 * composer declines.
 *
 * Callers evaluate this at the moment focus would move, never from a value
 * captured during an earlier render.
 */
export interface ApprovalFocusContext {
  /** `document.activeElement` of the composer's document. */
  readonly activeElement: Element | null;
  /** That document's body. */
  readonly body: HTMLElement | null;
  /** The composer root, or null when no composer is mounted. */
  readonly composerRoot: Element | null;
  /** The composer's draft text, trimmed by the policy. */
  readonly composerDraftText: string;
  /** Whether an IME composition is in progress in the composer. */
  readonly composing: boolean;
  /** Whether a modal dialog or menu blocks acquisition, even from the body. */
  readonly modalOpen: boolean;
  /**
   * Whether a key was pressed in the composer's document within
   * {@link RECENT_KEYSTROKE_MS} ({@link typedRecently}).
   */
  readonly typedRecently: boolean;
}

export function canApprovalTakeFocus(context: ApprovalFocusContext): boolean {
  const { activeElement, body, composerRoot } = context;
  if (activeElement === null || body === null || composerRoot === null) {
    return false;
  }
  // Slate may not have committed composed text yet, so a composition counts
  // as a draft wherever focus is.
  if (context.composing) return false;
  if (context.modalOpen) return false;
  if (activeElement === body) return true;
  if (!composerRoot.contains(activeElement)) return false;
  if (context.typedRecently) return false;
  return context.composerDraftText.trim().length === 0;
}

/** How long after a keystroke an empty composer still counts as in use. */
export const RECENT_KEYSTROKE_MS = 1500;

const lastKeystrokeAt = new WeakMap<Document, number>();

/**
 * Starts timing keystrokes in `doc` for {@link typedRecently}. Idempotent;
 * the listener lives as long as the document.
 */
export function trackKeystrokes(doc: Document): void {
  if (lastKeystrokeAt.has(doc)) return;
  lastKeystrokeAt.set(doc, Number.NEGATIVE_INFINITY);
  doc.addEventListener(
    'keydown',
    (): void => {
      lastKeystrokeAt.set(doc, Date.now());
    },
    true,
  );
}

/**
 * Whether a key was pressed in `doc` within {@link RECENT_KEYSTROKE_MS}.
 * False until {@link trackKeystrokes} has started timing it.
 */
export function typedRecently(
  doc: Document,
  now: number = Date.now(),
): boolean {
  const at = lastKeystrokeAt.get(doc);
  return at !== undefined && now - at < RECENT_KEYSTROKE_MS;
}
