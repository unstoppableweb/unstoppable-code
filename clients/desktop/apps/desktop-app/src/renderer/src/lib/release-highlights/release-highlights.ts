import {
  applyReleaseNotesBrand,
  changelogUrl,
  compareReleaseVersions,
  isPresentableReleaseNotesEntry,
  parseReleaseVersion,
  resolveReleaseNotesEntry,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';
import { brandText } from '@/lib/brand';
import { emitPreferencesUpdated } from '@/lib/preferences-events';

export function brandReleaseNotesEntry(
  entry: ReleaseNotesEntry,
): ReleaseNotesEntry {
  return applyReleaseNotesBrand(entry, { appName: brandText.appName });
}

export function resolveManualReleaseNotesEntry(
  appVersion: string | null,
  entries: readonly ReleaseNotesEntry[],
): ReleaseNotesEntry | null {
  if (!appVersion) return null;
  const current = parseReleaseVersion(appVersion);
  if (current) {
    const entry = resolveReleaseNotesEntry(appVersion, entries);
    return entry && isPresentableReleaseNotesEntry(entry, current)
      ? entry
      : null;
  }
  return null;
}

export async function resolveReleaseNotesUrl(
  entry: ReleaseNotesEntry,
): Promise<string | null> {
  if (typeof window.api?.getCanopyCloudBaseUrl !== 'function') return null;
  try {
    const origin = await window.api.getCanopyCloudBaseUrl();
    return origin ? changelogUrl(origin, entry) : null;
  } catch {
    return null;
  }
}

let writeChain: Promise<void> = Promise.resolve();
let highestWrittenVersion: string | null = null;

export function recordReleaseHighlightsVersion(version: string): Promise<void> {
  const run = async (): Promise<void> => {
    const target = parseReleaseVersion(version);
    if (!target) return;
    const written =
      highestWrittenVersion === null
        ? null
        : parseReleaseVersion(highestWrittenVersion);
    if (written && compareReleaseVersions(written, target) >= 0) return;
    try {
      const saved = await window.api.savePreferences({
        releaseHighlightsLastSeenVersion: target.normalized,
      });
      highestWrittenVersion = saved.releaseHighlightsLastSeenVersion;
      emitPreferencesUpdated(saved);
    } catch {}
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}
