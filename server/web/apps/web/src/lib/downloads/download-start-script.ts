import 'server-only';
import {
  downloadIntentHref,
  type DownloadStartIntent,
} from './download-contract';

/** Mount once per document with the request nonce, only for eligible humans. */
export function buildDownloadStartScript(intent: DownloadStartIntent): string {
  const href = JSON.stringify(
    downloadIntentHref(intent.platform, intent.source),
  )
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  // Claim the document before registering readiness, so repeated evaluation,
  // hydration and restoration of this document cannot schedule another attempt.
  return `(function(){if(document.__canopyDownloadStarted)return;document.__canopyDownloadStarted=true;function start(){try{window.location.assign(${href});}catch(e){}}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();})();`;
}

/** Supply as a meta content attribute; HTML escaping belongs to the renderer. */
export function downloadStartRefreshContent(
  intent: DownloadStartIntent,
): string {
  return `0;url=${downloadIntentHref(intent.platform, intent.source)}`;
}
