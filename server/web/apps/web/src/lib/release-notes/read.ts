import 'server-only';
import { readViewerSession } from '@/lib/account/viewer-session';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { ReleaseNotesFeed } from '@canopy/protocol/release-notes';
import { readDatabaseReleaseNotes } from './service';
import { parseReleaseNotesQuery, type ReleaseNotesQuery } from './query';

/**
 * Who may read release notes: an anonymous visitor, a valid API key, or an
 * active signed-in person. Authenticate the request; never accept a
 * caller-supplied user. An auth failure refuses rather than answer as
 * someone else.
 */
async function releaseNotesReadAllowed(request: Request): Promise<boolean> {
  try {
    if (request.headers.has('authorization'))
      return (await getCurrentCanopyApiUser(request)).ok;
    const session = await readViewerSession(request.headers);
    return session === null || session.user.status === 'ACTIVE';
  } catch {
    return false;
  }
}

/** One published projection, reached only after the request gate. */
async function readPublishedReleaseNotes(
  query: ReleaseNotesQuery = {},
): Promise<ReleaseNotesFeed | null> {
  try {
    return await readDatabaseReleaseNotes(query);
  } catch {
    return null;
  }
}

export async function releaseNotesResponse(
  request?: Request,
): Promise<Response> {
  let query: ReleaseNotesQuery;
  try {
    const search = request
      ? new URL(request.url).searchParams
      : new URLSearchParams();
    if (
      search.getAll('version').length > 1 ||
      search.getAll('before').length > 1
    )
      throw new Error('Duplicate cursor');
    query = parseReleaseNotesQuery({
      version: search.get('version') ?? undefined,
      before: search.get('before') ?? undefined,
    });
  } catch {
    return Response.json(
      { error: 'Use one canonical stable version or history cursor' },
      {
        status: 400,
        headers: {
          'Cache-Control': 'private, no-store',
          'Access-Control-Allow-Origin': '*',
        },
      },
    );
  }
  if (
    !(await releaseNotesReadAllowed(
      request ??
        new Request('https://release-notes.invalid/api/v1/release-notes'),
    ))
  ) {
    return Response.json(
      { error: 'Not found' },
      {
        status: 404,
        headers: {
          'Cache-Control': 'private, no-store',
          'Access-Control-Allow-Origin': '*',
        },
      },
    );
  }
  const feed = await readPublishedReleaseNotes(query);
  return Response.json(
    feed ?? { error: 'Release notes are temporarily unavailable' },
    {
      status: feed ? 200 : 503,
      headers: {
        // Never cache a targeted response or share cookies across origins.
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, no-store',
      },
    },
  );
}
