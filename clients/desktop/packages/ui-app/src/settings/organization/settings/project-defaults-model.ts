import { capabilitySetupItemName } from '../../../capability/project-setup/project-setup-model';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  capabilitySetupItemKey,
  type CapabilitySetupConnectorItem,
  type CapabilitySetupConnectorRef,
  type CapabilitySetupRecommendedConnectorItem,
  type CapabilitySetupItem,
  type CapabilitySetupItemRef,
} from '@canopy/protocol/canopy-core';

export type ProjectDefaultKind = 'skill' | 'plugin' | 'agent' | 'pipeline';

export interface ProjectDefaultRef {
  readonly kind: ProjectDefaultKind;
  readonly id: string;
}

export interface ProjectDefaultRow {
  readonly key: string;
  readonly ref: ProjectDefaultRef;
  readonly name: string;
  readonly description: string | null;
  readonly sharedBy: string | null;
  readonly available: boolean;
  readonly isDefault: boolean;
}

export interface ProjectDefaultsState {
  readonly revision: number;
  readonly items: readonly CapabilitySetupItem[];
  readonly candidates: readonly CapabilitySetupItem[];
  readonly canEdit: boolean;
  readonly connectors: ProjectDefaultConnectors | null;
  readonly recommendedConnectors?: {
    readonly items: readonly CapabilitySetupRecommendedConnectorItem[];
  };
  readonly issueTracker?: IssueTrackerConnection | null;
  readonly suggestedBots?: {
    readonly items: readonly unknown[];
    readonly candidates: readonly unknown[];
  };
}

function listedRef(
  ref: CapabilitySetupItemRef,
  kind: ProjectDefaultKind,
): ProjectDefaultRef | null {
  return ref.kind === kind ? { kind, id: ref.id } : null;
}

function normalizedPersonName(name: string | undefined): string | null {
  const trimmed = name?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

export function projectDefaultRows(
  state: ProjectDefaultsState,
  kind: ProjectDefaultKind,
): ProjectDefaultRow[] {
  const savedByKey = new Map(
    state.items.map((item) => [capabilitySetupItemKey(item.ref), item]),
  );
  const rows: ProjectDefaultRow[] = [];
  const listed = new Set<string>();
  const add = (
    item: CapabilitySetupItem,
    isDefault: boolean,
    fallbackSharedBy?: CapabilitySetupItem['sharedBy'],
  ): void => {
    const ref = listedRef(item.ref, kind);
    if (ref === null) return;
    const key = capabilitySetupItemKey(item.ref);
    if (listed.has(key)) return;
    listed.add(key);
    const sharedBy =
      item.sharedBy !== undefined ? item.sharedBy : fallbackSharedBy;
    rows.push({
      key,
      ref,
      name: capabilitySetupItemName(item),
      description: item.description,
      sharedBy: item.available ? normalizedPersonName(sharedBy?.name) : null,
      available: item.available,
      isDefault,
    });
  };
  for (const candidate of state.candidates) {
    const saved = savedByKey.get(capabilitySetupItemKey(candidate.ref));
    if (saved) add(saved, true, candidate.sharedBy);
    else add(candidate, false);
  }
  for (const item of state.items) add(item, true);
  return rows;
}

export function searchFold(text: string): string {
  return text.toLocaleLowerCase().replace(/ς/gu, 'σ');
}

export function matchesProjectDefaultSearch(
  row: ProjectDefaultRow,
  query: string,
): boolean {
  const needle = searchFold(query.trim());
  if (needle === '') return true;
  return [row.name, row.description, row.sharedBy].some(
    (text): boolean => text !== null && searchFold(text).includes(needle),
  );
}

export function projectDefaultsWith(
  items: readonly CapabilitySetupItem[],
  ref: ProjectDefaultRef,
  on: boolean,
): CapabilitySetupItemRef[] {
  const key = capabilitySetupItemKey(ref);
  const kept = items
    .filter((item) => item.available)
    .map((item) => item.ref)
    .filter((stored) => capabilitySetupItemKey(stored) !== key);
  return on ? [...kept, ref] : kept;
}

export interface ProjectDefaultConnectors {
  readonly items: readonly CapabilitySetupConnectorItem[];
  readonly candidates: readonly CapabilitySetupConnectorItem[];
}

export interface ProjectDefaultConnectorRow {
  readonly key: string;
  readonly ref: CapabilitySetupConnectorRef;
  readonly name: string;
  readonly identityKind: CapabilitySetupConnectorItem['identityKind'];
  readonly connectedBy: string | null;
  readonly available: boolean;
  readonly needsSignIn: boolean;
  readonly isDefault: boolean;
}

export function projectDefaultConnectorRows(
  connectors: ProjectDefaultConnectors,
): ProjectDefaultConnectorRow[] {
  const savedById = new Map(
    connectors.items.map((item) => [item.ref.id, item]),
  );
  const rows: ProjectDefaultConnectorRow[] = [];
  const listed = new Set<string>();
  const add = (
    item: CapabilitySetupConnectorItem,
    isDefault: boolean,
    fallbackConnectedBy?: CapabilitySetupConnectorItem['connectedBy'],
  ): void => {
    if (listed.has(item.ref.id)) return;
    listed.add(item.ref.id);
    const connectedBy =
      item.connectedBy !== undefined ? item.connectedBy : fallbackConnectedBy;
    rows.push({
      key: `connector-${item.ref.id}`,
      ref: item.ref,
      name: item.available ? item.name : 'Removed connection',
      identityKind: item.identityKind,
      connectedBy: item.available
        ? normalizedPersonName(connectedBy?.name)
        : null,
      available: item.available,
      needsSignIn:
        item.available &&
        (item.status === 'needsSignIn' || item.status === 'disconnected'),
      isDefault,
    });
  };
  for (const candidate of connectors.candidates) {
    const saved = savedById.get(candidate.ref.id);
    if (saved) add(saved, true, candidate.connectedBy);
    else add(candidate, false);
  }
  for (const item of connectors.items) add(item, true);
  return rows;
}

export function defaultConnectorsWith(
  items: readonly CapabilitySetupConnectorItem[],
  ref: CapabilitySetupConnectorRef,
  on: boolean,
): CapabilitySetupConnectorRef[] {
  const kept = items
    .filter((item) => item.available && item.ref.id !== ref.id)
    .map((item) => item.ref);
  return on ? [...kept, ref] : kept;
}

export function availableDefaultRefs(
  items: readonly CapabilitySetupItem[],
): CapabilitySetupItemRef[] {
  return items.filter((item) => item.available).map((item) => item.ref);
}
