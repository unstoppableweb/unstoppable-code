export interface ApprovalFocusContext {
  readonly activeElement: Element | null;
  readonly body: HTMLElement | null;
  readonly composerRoot: Element | null;
  readonly composerDraftText: string;
  readonly composing: boolean;
  readonly modalOpen: boolean;
  readonly typedRecently: boolean;
}

export function canApprovalTakeFocus(context: ApprovalFocusContext): boolean {
  const { activeElement, body, composerRoot } = context;
  if (activeElement === null || body === null || composerRoot === null) {
    return false;
  }
  if (context.composing) return false;
  if (context.modalOpen) return false;
  if (activeElement === body) return true;
  if (!composerRoot.contains(activeElement)) return false;
  if (context.typedRecently) return false;
  return context.composerDraftText.trim().length === 0;
}

export const RECENT_KEYSTROKE_MS = 1500;

const lastKeystrokeAt = new WeakMap<Document, number>();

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

export function typedRecently(
  doc: Document,
  now: number = Date.now(),
): boolean {
  const at = lastKeystrokeAt.get(doc);
  return at !== undefined && now - at < RECENT_KEYSTROKE_MS;
}
