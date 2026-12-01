import type {
  CoreWorktreeResidueCoverage,
  CoreWorktreeResidueWarning,
} from '@canopy/protocol/canopy-core';
import { type ContainedResidueFs, type ReadBudget } from './contained-fs';
import { parseWorktreeStoreEntry, type ResidueRoot } from './layout';
import { encodeResidueName } from './encode';
import type { ScannedEntry } from './types';
export async function scanResidue(
  fs: ContainedResidueFs,
  roots: ResidueRoot[],
  budget: ReadBudget,
  ignoredSlots: ReadonlySet<string>,
): Promise<{
  entries: ScannedEntry[];
  coverage: CoreWorktreeResidueCoverage[];
  warnings: CoreWorktreeResidueWarning[];
}> {
  const entries: ScannedEntry[] = [];
  const coverage: CoreWorktreeResidueCoverage[] = [];
  const warnings: CoreWorktreeResidueWarning[] = [];
  for (const root of roots) {
    const listing = await fs.list(root.path, budget);
    const start = entries.length;
    for (const disk of listing.entries) {
      const encoded = encodeResidueName(disk.name);
      const parsed: ScannedEntry['parsed'] =
        encoded.nameEncoding === 'text'
          ? parseWorktreeStoreEntry(root, encoded.name)
          : { keyKind: 'none', reason: 'not-a-key' };
      if (
        root.id === 'browser-task-slots' &&
        parsed.key &&
        ignoredSlots.has(parsed.key)
      )
        continue;
      const entry: ScannedEntry = { disk, root, parsed };
      if (
        root.id === 'worktree-data' &&
        disk.kind === 'directory' &&
        parsed.key
      ) {
        // Only probe emptiness. Never walk metadata or checkout content.
        const child = await fs.list(disk.path, budget, 1);
        entry.empty = child.state === 'scanned' && child.entries.length === 0;
        if (child.state !== 'scanned' && child.entries.length === 0)
          entry.empty = undefined;
      }
      entries.push(entry);
    }
    coverage.push({
      root: root.id,
      state: listing.state,
      ...(listing.reason && { reason: listing.reason }),
      entries: entries.length - start,
    });
    if (listing.state === 'unsafe')
      warnings.push({
        code:
          listing.reason === 'root-changed' ? 'root-changed' : 'unsafe-root',
        root: root.id,
      });
    if (listing.reason === 'permission')
      warnings.push({ code: 'permission-denied', root: root.id });
    if (listing.reason === 'time-budget' || listing.reason === 'entry-budget')
      warnings.push({ code: listing.reason, root: root.id });
    if (listing.vanished)
      warnings.push({ code: 'vanished-during-scan', root: root.id });
    if (listing.aliases) warnings.push({ code: 'case-alias', root: root.id });
  }
  coverage.push({
    root: 'browser-legacy-partitions',
    state: 'not-in-scope',
    reason: 'electron-session-root',
    entries: 0,
  });
  return { entries, coverage, warnings };
}
