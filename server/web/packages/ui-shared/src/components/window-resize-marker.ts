export const WINDOW_RESIZING_ATTRIBUTE = 'data-window-resizing';

const SETTLE_MS = 200;
const SCOPE_SELECTOR = '.canopy-shed-scope';

interface ResizeMarker {
  users: number;
  readonly dispose: () => void;
}

const markers = new WeakMap<Window, ResizeMarker>();

function createMarker(view: Window): ResizeMarker {
  let settleTimer: number | null = null;
  let marked: Element[] = [];
  const clear = (): void => {
    settleTimer = null;
    for (const element of marked) {
      element.removeAttribute(WINDOW_RESIZING_ATTRIBUTE);
    }
    marked = [];
  };
  const onResize = (): void => {
    if (settleTimer === null) {
      marked = Array.from(view.document.querySelectorAll(SCOPE_SELECTOR));
      for (const element of marked) {
        element.setAttribute(WINDOW_RESIZING_ATTRIBUTE, '');
      }
    } else {
      view.clearTimeout(settleTimer);
    }
    settleTimer = view.setTimeout(clear, SETTLE_MS);
  };
  view.addEventListener('resize', onResize);
  return {
    users: 0,
    dispose: (): void => {
      view.removeEventListener('resize', onResize);
      if (settleTimer !== null) view.clearTimeout(settleTimer);
      clear();
    },
  };
}

export function retainWindowResizeMarker(view: Window): () => void {
  const marker = markers.get(view) ?? createMarker(view);
  markers.set(view, marker);
  marker.users += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    marker.users -= 1;
    if (marker.users === 0) {
      marker.dispose();
      markers.delete(view);
    }
  };
}
