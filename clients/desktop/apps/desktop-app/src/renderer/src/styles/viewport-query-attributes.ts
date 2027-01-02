const QUERIES_PROPERTY = '--canopy-viewport-queries';

function publishedQueries(): string[] {
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(QUERIES_PROPERTY)
    .trim();
  const list = raw.replace(/^["']|["']$/g, '');
  return list === '' ? [] : list.split('|');
}

let installed: { key: string; stop: () => void } | null = null;

function watch(
  queries: readonly string[],
  root: HTMLElement,
  view: Window,
): () => void {
  const stops = queries.map((query, index) => {
    const attribute = `data-vq-${index}`;
    const media = view.matchMedia(query);
    const apply = (): void => {
      root.toggleAttribute(attribute, media.matches);
    };
    apply();
    media.addEventListener('change', apply);
    return (): void => {
      media.removeEventListener('change', apply);
      root.removeAttribute(attribute);
    };
  });
  return (): void => {
    for (const stop of stops) stop();
  };
}

function sync(): void {
  const queries = publishedQueries();
  const key = queries.join('|');
  if (installed?.key === key) return;
  installed?.stop();
  installed = { key, stop: watch(queries, document.documentElement, window) };
}

export function watchViewportQueryAttributesIn(child: Document): () => void {
  const view = child.defaultView;
  if (view === null || typeof view.matchMedia !== 'function') {
    return (): void => {};
  }
  return watch(publishedQueries(), child.documentElement, view);
}

export function installViewportQueryAttributes(): void {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return;
  }
  sync();
  const settled = (): boolean =>
    import.meta.hot === undefined && installed !== null && installed.key !== '';
  if (settled() || typeof MutationObserver === 'undefined') return;
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      sync();
      if (settled()) observer.disconnect();
    });
  });
  observer.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  window.addEventListener('load', sync, { once: true });
}
