import { TextDecoder } from 'node:util';
import {
  isHostAbsolutePath,
  CORE_WORKTREE_RESIDUE_LIMITS,
  type CoreWorktreeResidueEntry,
  type CoreWorktreeResidueResult,
} from '@canopy/protocol/canopy-core';
export function encodeResidueName(
  bytes: Buffer,
): Pick<CoreWorktreeResidueEntry, 'name' | 'nameEncoding'> {
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    if (
      bytes.length <= 255 &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) &&
      !isHostAbsolutePath(text) &&
      !text.startsWith('hex:')
    )
      return { name: text, nameEncoding: 'text' };
  } catch {
    /* Invalid UTF-8 is reversible only as bytes. */
  }
  return { name: bytes.toString('hex'), nameEncoding: 'hex' };
}
const order = [
  'orphan-name',
  'orphan-uuid',
  'orphan-checkout',
  'unclassified',
  'pending',
  'restore-residue',
  'archive-attributed',
  'archived',
  'retired',
  'active',
];
export function boundResidueEntries(
  all: CoreWorktreeResidueEntry[],
): Pick<CoreWorktreeResidueResult, 'entries' | 'totals' | 'truncated'> {
  const totals: CoreWorktreeResidueResult['totals'] = {
    active: { entries: 0 },
    pending: { entries: 0 },
    archived: { entries: 0 },
    'archive-attributed': { entries: 0 },
    'restore-residue': { entries: 0 },
    'orphan-name': { entries: 0 },
    'orphan-uuid': { entries: 0 },
    'orphan-checkout': { entries: 0 },
    retired: { entries: 0 },
    unclassified: { entries: 0 },
  };
  for (const entry of all) totals[entry.class].entries += 1;
  const entries: CoreWorktreeResidueEntry[] = [];
  let bytes = 2;
  all.sort(
    (a, b) =>
      order.indexOf(a.class) - order.indexOf(b.class) ||
      a.root.localeCompare(b.root) ||
      a.name.localeCompare(b.name),
  );
  for (const entry of all) {
    const size =
      Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
    if (
      entries.length >= CORE_WORKTREE_RESIDUE_LIMITS.entries ||
      bytes + size > CORE_WORKTREE_RESIDUE_LIMITS.encodedBytes
    )
      break;
    bytes += size;
    entries.push(entry);
  }
  return { entries, totals, truncated: entries.length < all.length };
}
