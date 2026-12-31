import type { MouseEvent } from 'react';
import { getWindow } from '../lib/window-registry';

const DRAG_THRESHOLD_PX = 4;

export function selectInlineCodeOnDoubleClick(
  event: MouseEvent<HTMLElement>,
): void {
  if (event.button !== 0 || event.detail !== 2 || event.shiftKey) return;
  const { clientX, clientY, currentTarget, target } = event;
  const view = getWindow(currentTarget);
  if (!(target instanceof view.Element)) return;
  const code = target.closest('code');
  if (!code || code.closest('pre')) return;
  let dragged = false;
  const trackDrag = (move: globalThis.MouseEvent): void => {
    dragged ||=
      Math.hypot(move.clientX - clientX, move.clientY - clientY) >=
      DRAG_THRESHOLD_PX;
  };
  view.document.addEventListener('mousemove', trackDrag);
  view.document.addEventListener(
    'mouseup',
    () => {
      view.document.removeEventListener('mousemove', trackDrag);
      if (!dragged) view.getSelection()?.selectAllChildren(code);
    },
    { once: true },
  );
}
