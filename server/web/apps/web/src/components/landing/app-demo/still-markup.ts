import { withWindowTrims } from './app-window';

let pristine: string | null = null;
let documentCssInstalled = false;
let loading: Promise<string> | null = null;

export function rememberStillMarkup(markup: string): void {
  if (markup !== '') pristine ??= markup;
}

function installDocumentCss(css: string): void {
  if (documentCssInstalled || css === '') return;
  documentCssInstalled = true;
  if (document.querySelector('style[data-app-demo-css]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-app-demo-css', '');
  style.textContent = css;
  document.head.appendChild(style);
}

export function rememberDocumentCss(): void {
  documentCssInstalled = true;
}

export function loadStillMarkup(): Promise<string> {
  if (pristine !== null) return Promise.resolve(pristine);
  loading ??= import('./generated/snapshot.generated').then((module) => {
    installDocumentCss(module.SNAPSHOT_DOCUMENT_CSS);
    pristine ??= withWindowTrims(module.SNAPSHOT_SHADOW_HTML);
    return pristine;
  });
  return loading;
}
