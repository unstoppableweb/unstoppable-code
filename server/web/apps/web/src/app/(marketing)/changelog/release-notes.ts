import 'server-only';
import {
  applyReleaseNotesBrand,
  publishedReleaseNotesEntries,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';

/** Public page data only: draft content never enters this projection. */
export async function getChangelogEntries(
  appName: string,
  entries: readonly ReleaseNotesEntry[] = [],
): Promise<readonly ReleaseNotesEntry[]> {
  return publishedReleaseNotesEntries(entries).map((entry) =>
    applyReleaseNotesBrand(entry, { appName }),
  );
}
