import { brandText } from '@/lib/brand';
import { extractIpcErrorMessage } from '@/lib/errors';

export interface SourceLoadError {
  readonly source: string;
  readonly message: string;
  readonly stale?: boolean;
}

export interface LoadErrorSummary {
  readonly title: string;
  readonly message: string;
}

const LAST_LIST_SHOWN = 'Showing the last list.';

const CLOUD_NOT_CONFIGURED_REGEX = /base URL is not configured/i;

export function describeLoadError(message: string): string {
  const cleaned = extractIpcErrorMessage(message).trim();
  if (CLOUD_NOT_CONFIGURED_REGEX.test(cleaned)) {
    return `${brandText.appName} Cloud isn't set up in this build.`;
  }
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function describeSources(sources: readonly string[]): string {
  const lowered = sources.map((source) =>
    /^[A-Z][a-z]/.test(source)
      ? source.charAt(0).toLowerCase() + source.slice(1)
      : source,
  );
  const shared = 'shared ';
  if (lowered.length > 1 && lowered.every((s) => s.startsWith(shared))) {
    return `${shared}${joinList(lowered.map((s) => s.slice(shared.length)))}`;
  }
  return joinList(lowered);
}

export function summarizeLoadErrors(
  errors: readonly SourceLoadError[],
): LoadErrorSummary | null {
  if (errors.length === 0) return null;
  const groups = new Map<
    string,
    { reason: string; stale: boolean; sources: string[] }
  >();
  for (const { source, message, stale = false } of errors) {
    const reason = describeLoadError(message);
    const key = `${stale ? 'stale' : 'empty'}\0${reason}`;
    const group = groups.get(key) ?? { reason, stale, sources: [] };
    group.sources.push(source);
    groups.set(key, group);
  }
  const all = Array.from(groups.values());
  const allSources = all.flatMap(({ sources }) => sources);
  const allStale = all.every(({ stale }) => stale);
  const title = `Couldn't ${allStale ? 'refresh' : 'load'} ${describeSources(allSources)}.`;
  const explain = ({
    reason,
    stale,
  }: {
    reason: string;
    stale: boolean;
  }): string => (stale ? `${reason} ${LAST_LIST_SHOWN}` : reason);
  if (all.length === 1) {
    return { title, message: explain(all[0]) };
  }
  return {
    title,
    message: all
      .map((group) => {
        const named = describeSources(group.sources);
        return `${named.charAt(0).toUpperCase()}${named.slice(1)}: ${explain(group)}`;
      })
      .join(' '),
  };
}
