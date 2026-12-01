import 'server-only';
import { shouldRecordHumanView } from '@/lib/analytics/view-request-filter';
import { getConfiguredReleaseStream } from '@/lib/desktop-download-service';
import {
  DOWNLOAD_STARTED_PATH,
  parseDownloadStartIntent,
  type DownloadStartIntent,
} from './download-contract';
import {
  buildDownloadStartScript,
  downloadStartRefreshContent,
} from './download-start-script';

export interface DownloadStartRequest {
  intent: DownloadStartIntent;
  nonce: string | null;
  autoStart: boolean;
  script: string | null;
  refreshContent: string | null;
}

/**
 * Root layouts do not receive searchParams. The proxy overwrites this header
 * with the current path and query, allowing the same request validation to
 * prepare the noscript fallback in the document head without a new transport.
 */
export function resolveDownloadStartDocument(
  requestHeaders: Headers,
): DownloadStartRequest | null {
  const path = requestHeaders.get('x-canopy-pathname') ?? '';
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex);
  if (
    pathname !== DOWNLOAD_STARTED_PATH &&
    pathname !== `${DOWNLOAD_STARTED_PATH}/`
  ) {
    return null;
  }
  const query = new URLSearchParams(
    queryIndex < 0 ? '' : path.slice(queryIndex + 1),
  );
  const platform = query.getAll('platform');
  const source = query.getAll('source');
  return resolveDownloadStartRequest(
    {
      platform: platform.length === 1 ? platform[0] : platform,
      source: source.length === 1 ? source[0] : source,
    },
    requestHeaders,
  );
}

/**
 * Resolve per request, outside shared caches. Null requires a /download redirect.
 * This prepares transport data only; the tracker owns availability and attribution.
 */
export function resolveDownloadStartRequest(
  params: Record<string, string | string[] | undefined>,
  requestHeaders: Headers,
): DownloadStartRequest | null {
  const intent = parseDownloadStartIntent(params);
  if (!intent || getConfiguredReleaseStream() === 'internal') return null;
  const autoStart = shouldRecordHumanView(requestHeaders);
  return {
    intent,
    nonce: requestHeaders.get('x-nonce'),
    autoStart,
    script: autoStart ? buildDownloadStartScript(intent) : null,
    refreshContent: autoStart ? downloadStartRefreshContent(intent) : null,
  };
}
