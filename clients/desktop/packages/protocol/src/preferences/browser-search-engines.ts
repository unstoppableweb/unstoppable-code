import type { BrowserSearchEngine } from './types';

export const BROWSER_SEARCH_QUERY_PLACEHOLDER = '%s';

export const DEFAULT_BROWSER_SEARCH_ENGINE_ID = 'google';

export const MAX_CUSTOM_BROWSER_SEARCH_ENGINES = 50;

export const MAX_BROWSER_SEARCH_ENGINE_NAME_LENGTH = 80;

export const MAX_BROWSER_SEARCH_URL_TEMPLATE_LENGTH = 2048;

const GOOGLE: BrowserSearchEngine = {
  id: DEFAULT_BROWSER_SEARCH_ENGINE_ID,
  name: 'Google',
  urlTemplate: 'https://www.google.com/search?q=%s',
};

export const BUILT_IN_BROWSER_SEARCH_ENGINES: readonly BrowserSearchEngine[] = [
  GOOGLE,
  {
    id: 'bing',
    name: 'Bing',
    urlTemplate: 'https://www.bing.com/search?q=%s',
  },
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    urlTemplate: 'https://duckduckgo.com/?q=%s',
  },
  {
    id: 'brave',
    name: 'Brave Search',
    urlTemplate: 'https://search.brave.com/search?q=%s',
  },
  {
    id: 'ecosia',
    name: 'Ecosia',
    urlTemplate: 'https://www.ecosia.org/search?q=%s',
  },
];

export function isBuiltInBrowserSearchEngineId(id: string): boolean {
  return BUILT_IN_BROWSER_SEARCH_ENGINES.some((engine) => engine.id === id);
}

export function resolveBrowserSearchEngine(
  id: string | undefined,
  custom: readonly BrowserSearchEngine[],
): BrowserSearchEngine {
  if (id === undefined) {
    return GOOGLE;
  }
  return (
    BUILT_IN_BROWSER_SEARCH_ENGINES.find((engine) => engine.id === id) ??
    custom.find((engine) => engine.id === id) ??
    GOOGLE
  );
}

export function browserSearchUrlTemplateError(template: string): string | null {
  const trimmed = template.trim();
  if (!trimmed.includes(BROWSER_SEARCH_QUERY_PLACEHOLDER)) {
    return 'Include %s where the search words go.';
  }
  if (trimmed.length > MAX_BROWSER_SEARCH_URL_TEMPLATE_LENGTH) {
    return 'Enter a shorter URL.';
  }
  try {
    const parsed = new URL(
      trimmed.split(BROWSER_SEARCH_QUERY_PLACEHOLDER).join('query'),
    );
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    ) {
      return null;
    }
  } catch {}
  return 'Enter an http or https URL, like https://example.com/search?q=%s.';
}

export function buildBrowserSearchUrl(
  urlTemplate: string,
  query: string,
): string {
  const encoded = encodeURIComponent(query);
  const queryStart = urlTemplate.indexOf('?');
  return urlTemplate.replace(/%s/g, (_placeholder, offset: number) =>
    queryStart !== -1 && offset > queryStart
      ? encoded.replace(/%20/g, '+')
      : encoded,
  );
}

function isBrowserSearchEngine(value: unknown): value is BrowserSearchEngine {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record: Record<string, unknown> = { ...value };
  return (
    typeof record.id === 'string' &&
    typeof record.name === 'string' &&
    typeof record.urlTemplate === 'string'
  );
}

export function normalizeCustomBrowserSearchEngines(
  value: unknown,
): BrowserSearchEngine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const engines: BrowserSearchEngine[] = [];
  for (const entry of value) {
    if (!isBrowserSearchEngine(entry)) {
      continue;
    }
    const id = entry.id.trim();
    const name = entry.name.trim();
    const urlTemplate = entry.urlTemplate.trim();
    if (
      id.length === 0 ||
      seen.has(id) ||
      isBuiltInBrowserSearchEngineId(id) ||
      name.length === 0 ||
      name.length > MAX_BROWSER_SEARCH_ENGINE_NAME_LENGTH ||
      browserSearchUrlTemplateError(urlTemplate) !== null
    ) {
      continue;
    }
    seen.add(id);
    engines.push({ id, name, urlTemplate });
    if (engines.length >= MAX_CUSTOM_BROWSER_SEARCH_ENGINES) {
      break;
    }
  }
  return engines;
}
