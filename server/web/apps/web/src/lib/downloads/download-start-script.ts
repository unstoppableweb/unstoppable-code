import 'server-only';
import {
  downloadIntentHref,
  type DownloadStartIntent,
} from './download-contract';

export function buildDownloadStartScript(intent: DownloadStartIntent): string {
  const href = JSON.stringify(
    downloadIntentHref(intent.platform, intent.source),
  )
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `(function(){if(document.__canopyDownloadStarted)return;document.__canopyDownloadStarted=true;function start(){try{window.location.assign(${href});}catch(e){}}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();})();`;
}

export function downloadStartRefreshContent(
  intent: DownloadStartIntent,
): string {
  return `0;url=${downloadIntentHref(intent.platform, intent.source)}`;
}
