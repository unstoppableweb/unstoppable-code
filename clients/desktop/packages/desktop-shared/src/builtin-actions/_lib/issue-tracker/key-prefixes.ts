import { errorLine } from '../single-line';
import {
  IncompleteKeyPrefixesError,
  type TicketTrackerSession,
} from './provider';
import type { TicketTracker } from './resolve';

export interface KeyPrefixes {
  keyPrefixesFetched: boolean;
  keyPrefixesError: string | null;
  keyPrefixes: string[];
}

export const NO_KEY_PREFIXES: KeyPrefixes = {
  keyPrefixesFetched: false,
  keyPrefixesError: null,
  keyPrefixes: [],
};

function normalizeKeyPrefixes(prefixes: readonly string[]): string[] {
  return [
    ...new Set(
      prefixes
        .map((prefix) => prefix.trim().toUpperCase())
        .filter((prefix) => prefix.length > 0),
    ),
  ];
}

export async function readKeyPrefixes(
  session: TicketTrackerSession,
  site: string | undefined,
): Promise<KeyPrefixes> {
  try {
    const keyPrefixes = await session.listKeyPrefixes(site);
    return {
      keyPrefixesFetched: true,
      keyPrefixesError: null,
      keyPrefixes: normalizeKeyPrefixes(keyPrefixes),
    };
  } catch (error: unknown) {
    return {
      keyPrefixesFetched: false,
      keyPrefixesError: errorLine(error),
      keyPrefixes:
        error instanceof IncompleteKeyPrefixesError
          ? normalizeKeyPrefixes(error.keyPrefixes)
          : [],
    };
  }
}

export async function narrowByKeyPrefix(
  ticketId: string,
  matching: readonly TicketTracker[],
): Promise<{
  readonly trackers: readonly TicketTracker[];
  readonly unanswered: readonly string[];
}> {
  if (matching.length <= 1) return { trackers: matching, unanswered: [] };
  const prefix = ticketId.slice(0, ticketId.lastIndexOf('-')).toUpperCase();
  const answers = await Promise.all(
    matching.map(async (tracker) => {
      const read =
        tracker.session === null
          ? NO_KEY_PREFIXES
          : await readKeyPrefixes(tracker.session, tracker.site);
      return { tracker, read, hasPrefix: read.keyPrefixes.includes(prefix) };
    }),
  );
  const possible = answers.filter(
    ({ read, hasPrefix }) => hasPrefix || !read.keyPrefixesFetched,
  );
  return {
    trackers: answers.some(({ hasPrefix }) => hasPrefix)
      ? possible.map(({ tracker }) => tracker)
      : matching,
    unanswered: possible.flatMap(({ read, hasPrefix }) =>
      hasPrefix || read.keyPrefixesError === null
        ? []
        : [read.keyPrefixesError],
    ),
  };
}
