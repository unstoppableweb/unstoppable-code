import { mcpServerLoadsOnHarness } from '@canopy/protocol/mcp-servers';
import {
  ITEM_INSTALL_HARNESSES,
  harnessSkipSentence,
  type HarnessCompatibility,
  type HarnessCompatibilityHarness,
} from '@canopy/protocol/plugins';
import { customizeHarnessLabel } from './customize-discovery';
import type {
  UnifiedEntryHarnessRecord,
  UnifiedPluginEntry,
} from './unified-plugin-entry';

export interface HarnessCatchUpTarget {
  readonly entryId: string;
  readonly name: string;
  readonly record: UnifiedEntryHarnessRecord;
  readonly harnesses: readonly HarnessCompatibilityHarness[];
}

export interface HarnessCatchUpOffer {
  readonly harnesses: readonly HarnessCompatibilityHarness[];
  readonly targets: readonly HarnessCatchUpTarget[];
  readonly cannotAdd: readonly HarnessCatchUpNote[];
}

function mcpExclusionReason(
  compatibility: HarnessCompatibility | undefined,
  harness: HarnessCompatibilityHarness,
): string | undefined {
  if (mcpServerLoadsOnHarness(compatibility, harness)) return undefined;
  const result = compatibility?.harnesses[harness];
  return result?.level === 'unsupported'
    ? harnessSkipSentence(harness, result.reason)
    : `${customizeHarnessLabel(harness)} can't load its MCP servers.`;
}

export function harnessCatchUpOffer(
  entries: readonly UnifiedPluginEntry[],
  setUp: readonly HarnessCompatibilityHarness[],
): HarnessCatchUpOffer | undefined {
  const targets: HarnessCatchUpTarget[] = [];
  const cannotAdd: HarnessCatchUpNote[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.state !== 'installed' && entry.state !== 'needs-auth') continue;
    for (const record of entry.harnessInstalls?.records ?? []) {
      const key =
        record.item !== undefined
          ? `item:${record.item.kind}:${JSON.stringify(record.item)}`
          : `server:${record.serverId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const missing = ITEM_INSTALL_HARNESSES.filter(
        (harness) =>
          setUp.includes(harness) && !record.harnesses.includes(harness),
      );
      const harnesses: HarnessCompatibilityHarness[] = [];
      for (const harness of missing) {
        const reason =
          record.serverId !== undefined
            ? mcpExclusionReason(entry.harnessCompatibility, harness)
            : undefined;
        if (reason === undefined) harnesses.push(harness);
        else cannotAdd.push({ name: entry.name, harness, reason });
      }
      if (harnesses.length > 0)
        targets.push({
          entryId: entry.id,
          name: entry.name,
          record,
          harnesses,
        });
    }
  }
  if (targets.length === 0) return undefined;
  const missing = new Set(targets.flatMap((target) => target.harnesses));
  const offered = ITEM_INSTALL_HARNESSES.filter((harness) =>
    missing.has(harness),
  );
  return {
    harnesses: offered,
    targets,
    cannotAdd: cannotAdd.filter((note) => offered.includes(note.harness)),
  };
}

export function harnessCatchUpOfferKey(offer: HarnessCatchUpOffer): string {
  return offer.harnesses.join(',');
}

export function harnessListLabel(
  harnesses: readonly HarnessCompatibilityHarness[],
): string {
  const names = harnesses.map(customizeHarnessLabel);
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export interface HarnessCatchUpNote {
  readonly name: string;
  readonly harness: HarnessCompatibilityHarness;
  readonly reason: string;
}

export interface HarnessCatchUpResult {
  readonly added: number;
  readonly notAdded: readonly HarnessCatchUpNote[];
}

export interface HarnessCatchUpRecordedState {
  readonly status: string;
  readonly reason?: string;
}

export function harnessCatchUpTargetResult(
  target: HarnessCatchUpTarget,
  record: {
    readonly harnesses: Readonly<
      Partial<Record<HarnessCompatibilityHarness, HarnessCatchUpRecordedState>>
    >;
  } | null,
): { readonly added: boolean; readonly notes: HarnessCatchUpNote[] } {
  let added = false;
  const notes: HarnessCatchUpNote[] = [];
  for (const harness of target.harnesses) {
    const state = record?.harnesses[harness];
    if (state?.status === 'installed') added = true;
    else
      notes.push({
        name: target.name,
        harness,
        reason:
          record === null
            ? "It couldn't be added. Try again from its row."
            : (state?.reason ??
              `Nothing was recorded for ${customizeHarnessLabel(harness)}.`),
      });
  }
  return { added, notes };
}
