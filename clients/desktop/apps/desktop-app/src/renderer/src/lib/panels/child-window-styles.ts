import { toDisposable, type IDisposable } from '@canopy/ui-shared/panels';
import { watchViewportQueryAttributesIn } from '@/styles/viewport-query-attributes';

const MIRRORED_HTML_ATTRIBUTES = [
  'class',
  'data-scrollbars',
  'data-scrollbar-behavior',
  'data-theme',
  'data-ui-scale',
  'style',
] as const;

const STYLESHEET_SELECTOR = 'style, link[rel="stylesheet"]';

function cloneStylesheetNode(
  child: Document,
  source: Node,
): HTMLElement | null {
  if (source instanceof HTMLLinkElement) {
    const link = child.createElement('link');
    link.rel = 'stylesheet';
    link.href = source.href;
    if (source.media) {
      link.media = source.media;
    }
    return link;
  }

  if (source instanceof HTMLStyleElement) {
    const style = child.createElement('style');
    style.textContent = source.textContent;
    return style;
  }

  return null;
}

export function mirrorStylesheetsInto(child: Document): IDisposable {
  const openerHead = document.head;
  const clones = new Map<Node, HTMLElement>();

  const mirror = (source: Node): void => {
    if (clones.has(source)) {
      return;
    }

    const clone = cloneStylesheetNode(child, source);

    if (clone) {
      child.head.appendChild(clone);
      clones.set(source, clone);
    }
  };

  openerHead.querySelectorAll(STYLESHEET_SELECTOR).forEach((source) => {
    mirror(source);
  });

  const syncStyleText = (source: Node): void => {
    const clone = clones.get(source);

    if (clone instanceof HTMLStyleElement) {
      clone.textContent = source.textContent;
    }
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList' && record.target === openerHead) {
        record.addedNodes.forEach((added) => {
          mirror(added);
        });
        record.removedNodes.forEach((removed) => {
          const clone = clones.get(removed);

          if (clone) {
            clone.remove();
            clones.delete(removed);
          }
        });
        continue;
      }

      const target = record.target;
      const owner =
        target instanceof HTMLStyleElement ? target : target.parentNode;

      if (owner) {
        syncStyleText(owner);
      }
    }
  });

  observer.observe(openerHead, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  return toDisposable(() => {
    observer.disconnect();
    clones.clear();
  });
}

function copyHtmlAttributes(child: Document): void {
  const from = document.documentElement;
  const to = child.documentElement;

  for (const attribute of MIRRORED_HTML_ATTRIBUTES) {
    const value = from.getAttribute(attribute);

    if (value === null) {
      to.removeAttribute(attribute);
    } else {
      to.setAttribute(attribute, value);
    }
  }
}

export function mirrorHtmlAttributesInto(child: Document): IDisposable {
  copyHtmlAttributes(child);

  child.body.style.margin = '0';
  child.body.style.background = 'var(--bg-base)';
  child.body.style.color = 'var(--fg-primary)';

  const observer = new MutationObserver(() => {
    copyHtmlAttributes(child);
  });

  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [...MIRRORED_HTML_ATTRIBUTES],
  });
  const stopViewportQueries = watchViewportQueryAttributesIn(child);

  return toDisposable(() => {
    observer.disconnect();
    stopViewportQueries();
  });
}
