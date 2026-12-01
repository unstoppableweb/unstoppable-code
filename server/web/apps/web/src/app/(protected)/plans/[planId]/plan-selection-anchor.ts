import type { PlanCommentAnchor } from '@canopy/protocol/plans';

export interface BlockOffsets {
  start: number;
  end: number;
}

/**
 * Walk up from a selection range to the nearest rendered block carrying source
 * offsets (stamped by the shared source-position markdown renderer). Returns
 * null when the selection spans multiple blocks or sits outside that content.
 */
export function resolveBlockOffsets(
  range: Range,
  container: HTMLElement,
): BlockOffsets | null {
  const node = range.commonAncestorContainer;
  let element: HTMLElement | null =
    node instanceof HTMLElement ? node : node.parentElement;
  while (element && element !== container) {
    const start = element.dataset.mdStart;
    const end = element.dataset.mdEnd;
    if (start != null && end != null) {
      const startOffset = Number(start);
      const endOffset = Number(end);
      if (Number.isFinite(startOffset) && Number.isFinite(endOffset)) {
        return { start: startOffset, end: endOffset };
      }
    }
    element = element.parentElement;
  }
  return null;
}

/**
 * Build a document anchor from a rendered text selection (CAN-393).
 *
 * When the selection's containing block offsets are known, anchor the `quote`
 * to that block's raw markdown — a verbatim substring of `content` — while
 * keeping the user's highlighted text as `renderedText` for display. Otherwise
 * fall back to locating the selection verbatim, and finally to the rendered
 * text alone (a usable substring match for the desktop anchor reconciler).
 */
export function buildAnchorFromSelection(
  selectedText: string,
  content: string,
  block?: BlockOffsets | null,
): PlanCommentAnchor {
  const renderedText = selectedText.replace(/\s+/g, ' ').trim();

  if (
    block &&
    block.end > block.start &&
    block.start >= 0 &&
    block.end <= content.length
  ) {
    const quote = content.slice(block.start, block.end);
    const lineStart = content.slice(0, block.start).split('\n').length;
    const lineEnd = content.slice(0, block.end).split('\n').length;
    return { quote, renderedText, lineStart, lineEnd, source: 'document' };
  }

  const index = content.indexOf(selectedText);
  if (index >= 0) {
    const lineStart = content.slice(0, index).split('\n').length;
    const lineEnd = lineStart + selectedText.split('\n').length - 1;
    return {
      quote: selectedText,
      renderedText,
      lineStart,
      lineEnd,
      source: 'document',
    };
  }

  return { quote: renderedText, renderedText, source: 'document' };
}
