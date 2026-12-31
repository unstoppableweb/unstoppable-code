'use client';

import { useLayoutEffect, type RefObject } from 'react';
import {
  fitTextAtWordBoundary,
  wordLimitEnd,
} from './fit-text-at-word-boundary';
import { measureEllipsisWidth } from './measure-text-width';

const CLAMP_SLACK_PX = 1;
const FIT_TOLERANCE_PX = 0.5;

export interface WordBoundaryTruncationOptions {
  readonly hoverTitle?: boolean;
  readonly maxWords?: number;
}

function layoutAncestor(element: HTMLElement, view: Window): HTMLElement {
  for (
    let node = element.parentElement;
    node !== null;
    node = node.parentElement
  ) {
    const display = view.getComputedStyle(node).display;
    if (!display.startsWith('inline') && display !== 'contents') return node;
  }
  return element.ownerDocument.body;
}

function clipWidth(element: HTMLElement, view: Window): number {
  let width = Number.POSITIVE_INFINITY;
  for (
    let node = element.parentElement;
    node !== null;
    node = node.parentElement
  ) {
    const style = view.getComputedStyle(node);
    if (!style.display.startsWith('inline') && style.display !== 'contents') {
      break;
    }
    if (style.overflowX !== 'visible')
      width = Math.min(width, node.clientWidth);
  }
  return width;
}

function writeAttribute(
  element: HTMLElement,
  name: string,
  value: string | null,
): void {
  if (value === null) {
    if (element.hasAttribute(name)) element.removeAttribute(name);
  } else if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

export function useWordBoundaryTruncation(
  ref: RefObject<HTMLElement | null>,
  text: string,
  { hoverTitle = false, maxWords }: WordBoundaryTruncationOptions = {},
): void {
  useLayoutEffect(() => {
    const element = ref.current;
    const view = element?.ownerDocument.defaultView;
    if (
      !element ||
      !view ||
      !('ResizeObserver' in view) ||
      !('getBoundingClientRect' in view.Range.prototype)
    ) {
      return undefined;
    }
    const range = element.ownerDocument.createRange();
    const widthTo = (node: Text, end: number): number => {
      range.setStart(node, 0);
      range.setEnd(node, end);
      return range.getBoundingClientRect().width;
    };
    let titled = false;
    const apply = (
      maxWidth: string,
      truncated: 'word' | 'char' | null,
      visibleLength: number | null,
    ): void => {
      if (element.style.maxWidth !== maxWidth) {
        element.style.maxWidth = maxWidth;
      }
      writeAttribute(element, 'data-truncated', truncated);
      writeAttribute(
        element,
        'data-visible-length',
        visibleLength === null ? null : String(visibleLength),
      );
      if (hoverTitle && truncated !== null) {
        writeAttribute(element, 'title', text);
        titled = true;
      } else if (titled) {
        element.removeAttribute('title');
        titled = false;
      }
    };
    const measure = (): void => {
      element.style.maxWidth = '';
      const node = element.firstChild;
      if (!(node instanceof view.Text) || node.data.length === 0) {
        apply('', null, null);
        return;
      }
      const available = Math.min(
        element.getBoundingClientRect().width,
        clipWidth(element, view),
      );
      const limit =
        maxWords === undefined ? null : wordLimitEnd(node.data, maxWords);
      const clampAt = (end: number, ellipsis: number): number =>
        Math.ceil(widthTo(node, end) + ellipsis + CLAMP_SLACK_PX);
      const fullWidth = widthTo(node, node.data.length);
      if (fullWidth <= available + FIT_TOLERANCE_PX) {
        if (limit === null) {
          apply('', null, null);
          return;
        }
        const clamp = clampAt(limit, measureEllipsisWidth(element));
        if (clamp >= fullWidth) {
          apply('', null, null);
          return;
        }
        apply(`${clamp}px`, 'word', limit);
        return;
      }
      const ellipsis = measureEllipsisWidth(element);
      const fitted = fitTextAtWordBoundary(
        node.data,
        available - ellipsis - CLAMP_SLACK_PX,
        (candidate) => widthTo(node, candidate),
      );
      if (fitted === null) {
        apply('', 'char', null);
        return;
      }
      const end = limit === null ? fitted : Math.min(fitted, limit);
      apply(`${clampAt(end, ellipsis)}px`, 'word', end);
    };
    let measuredFor: string | null = null;
    const observer = new view.ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const signature = `${entry.contentRect.width}|${view.getComputedStyle(element).fontSize}`;
      if (signature === measuredFor) return;
      measuredFor = signature;
      measure();
    });
    observer.observe(layoutAncestor(element, view));
    return (): void => {
      observer.disconnect();
      element.style.maxWidth = '';
      element.removeAttribute('data-truncated');
      element.removeAttribute('data-visible-length');
      if (titled) element.removeAttribute('title');
    };
  }, [hoverTitle, maxWords, ref, text]);
}
