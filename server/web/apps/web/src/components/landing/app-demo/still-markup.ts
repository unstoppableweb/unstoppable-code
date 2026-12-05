/**
 * The app window's still picture on the client, without shipping it in the
 * page's JavaScript.
 *
 * The server sends the hero's picture in the page's HTML (a declarative
 * shadow root, `./hero-app-demo.tsx`); the browser build of the
 * `#landing-app-snapshot` import is an empty stub
 * (`./snapshot-markup.browser.ts`, mapped in apps/web/package.json
 * `imports`), so the 390 KB of markup is never in a client chunk the page
 * loads up front. The hero hands its parsed picture to this store as it
 * mounts. When there is
 * no server-drawn picture (a client-side navigation to the page), the
 * generated module loads once, as its own lazy chunk.
 */

import { withWindowTrims } from './app-window';

let pristine: string | null = null;
let documentCssInstalled = false;
let loading: Promise<string> | null = null;

/** The hero calls this with its server-drawn picture, before its demo runs. */
export function rememberStillMarkup(markup: string): void {
  if (markup !== '') pristine ??= markup;
}

/**
 * The window's fonts, registered properties and sizing go in the document
 * (a font face declared in a shadow root does not apply). The server puts
 * them beside the hero; this is for a page drawn on the client.
 */
function installDocumentCss(css: string): void {
  if (documentCssInstalled || css === '') return;
  documentCssInstalled = true;
  if (document.querySelector('style[data-app-demo-css]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-app-demo-css', '');
  style.textContent = css;
  document.head.appendChild(style);
}

/** Marks the server-drawn document CSS as present. */
export function rememberDocumentCss(): void {
  documentCssInstalled = true;
}

/** The window's shadow-root markup: the hero's copy, or the lazy module. */
export function loadStillMarkup(): Promise<string> {
  if (pristine !== null) return Promise.resolve(pristine);
  loading ??= import('./generated/snapshot.generated').then((module) => {
    installDocumentCss(module.SNAPSHOT_DOCUMENT_CSS);
    pristine ??= withWindowTrims(module.SNAPSHOT_SHADOW_HTML);
    return pristine;
  });
  return loading;
}
