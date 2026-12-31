import 'server-only';
import {
  applyReleaseNotesBrand,
  publishedReleaseNotesEntries,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';

export async function getChangelogEntries(
  appName: string,
  entries: readonly ReleaseNotesEntry[] = [],
): Promise<readonly ReleaseNotesEntry[]> {
  return publishedReleaseNotesEntries(entries).map((entry) =>
    applyReleaseNotesBrand(entry, { appName }),
  );
}
