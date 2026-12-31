import type { JSX } from 'react';
import {
  capabilityUnavailableDisposition,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type {
  UnifiedTableBadge,
  UnifiedTableToggleMode,
} from '@canopy/ui-shared';
import { Button } from '@canopy/ui-shared/components';

export function skillSelectionKey(sourceId: string, skillName: string): string {
  return `${sourceId}/${skillName}`;
}

export function pluginSelectionKey(
  marketplaceId: string,
  pluginName: string,
): string {
  return `${marketplaceId}/${pluginName}`;
}

export function mcpSelectionKey(serverId: string, configId: string): string {
  return `${serverId}/${configId}`;
}

export const INHERITED_DEFAULT_BADGE_LABELS = {
  project: 'Project default',
  global: 'Global default',
  organization: 'Organization default',
} as const;

export const CAPABILITY_NOT_SIGNED_IN_LABEL = 'Not signed in';
export const CAPABILITY_NEEDS_RECONNECTING_LABEL = 'Needs reconnecting';
export const CAPABILITY_NO_LONGER_AVAILABLE_LABEL = 'No longer available';
export const CAPABILITY_NO_LONGER_SHARED_LABEL = 'No longer shared with you';
export const CAPABILITY_DESKTOP_ONLY_LABEL = 'Available on desktop only';
export const CAPABILITY_TURNED_OFF_LABEL = 'Turned off';
export const CAPABILITY_REMOVE_LABEL = 'Remove';

export function capabilityUnavailableLabel(
  record: Pick<CapabilityUnavailable, 'reason' | 'disposition'>,
): string | undefined {
  if (capabilityUnavailableDisposition(record) === 'degraded') return undefined;
  switch (record.reason) {
    case 'deleted':
    case 'removed_from_catalog':
      return CAPABILITY_NO_LONGER_AVAILABLE_LABEL;
    case 'no_access':
      return CAPABILITY_NO_LONGER_SHARED_LABEL;
    case 'desktop_only':
      return CAPABILITY_DESKTOP_ONLY_LABEL;
    case 'turned_off':
      return CAPABILITY_TURNED_OFF_LABEL;
    case 'not_connected':
      return CAPABILITY_NOT_SIGNED_IN_LABEL;
    case 'needs_reconnect':
      return CAPABILITY_NEEDS_RECONNECTING_LABEL;
    case 'connections_unavailable':
      return 'Needs an account connection';
    case 'marketplace_sync_failed':
      return 'Marketplace sync failed';
    case 'awaiting_rematerialization':
      return 'Updating';
    case 'invalid_skill':
      return 'Needs fixing';
    case 'invalid_ref':
      return 'Not available in cloud chats';
    case 'limit_exceeded':
      return 'Over the limit';
    case 'catalog_disabled':
    case 'files_unavailable':
    case 'partial':
      return 'Unavailable right now';
    default:
      return undefined;
  }
}

export interface CapabilitySelectionRef {
  readonly kind: 'skill' | 'plugin' | 'mcp';
  readonly key: string;
}

export function capabilityUnavailableSelection(
  record: CapabilityUnavailable,
): CapabilitySelectionRef | null {
  const { ref } = record;
  if (ref.via.kind !== 'direct') return null;
  if (ref.kind === 'skill')
    return {
      kind: 'skill',
      key: skillSelectionKey(ref.sourceId, ref.skillName),
    };
  if (ref.kind === 'plugin')
    return {
      kind: 'plugin',
      key: pluginSelectionKey(ref.marketplaceId, ref.pluginName),
    };
  return { kind: 'mcp', key: mcpSelectionKey(ref.serverId, ref.configId) };
}

export function goneCapabilitySelections(
  unavailable: readonly CapabilityUnavailable[],
): CapabilitySelectionRef[] {
  return unavailable.flatMap((record) => {
    if (capabilityUnavailableDisposition(record) !== 'gone') return [];
    const selection = capabilityUnavailableSelection(record);
    return selection === null ? [] : [selection];
  });
}

export interface UnavailableStatusRow {
  key: string;
  badges?: UnifiedTableBadge[];
  toggleMode?: UnifiedTableToggleMode;
  toggleReason?: string;
}

export interface UnavailableSelectionRow {
  readonly kind: CapabilitySelectionRef['kind'];
  readonly key: string;
  readonly name: string;
  readonly badges: UnifiedTableBadge[];
  readonly toggleMode: 'unsupported';
  readonly toggleReason: string;
}

const UNNAMED_KIND_LABEL: Record<CapabilityUnavailable['ref']['kind'], string> =
  {
    skill: 'Skill',
    plugin: 'Plugin',
    mcpServer: 'MCP server',
  };

export interface UnavailableRowsOptions<Row extends UnavailableStatusRow> {
  readonly rowKey: (selection: CapabilitySelectionRef) => string;
  readonly isSelected: (selection: CapabilitySelectionRef) => boolean;
  readonly synthesize: (
    row: UnavailableSelectionRow,
    selection: CapabilitySelectionRef,
  ) => Row;
}

export interface UnavailableRowsProjection<Row> {
  readonly rows: Row[];
  readonly removableKeys: Set<string>;
  readonly added: { rowKey: string; selection: CapabilitySelectionRef }[];
}

export function withUnavailableRows<Row extends UnavailableStatusRow>(
  rows: readonly Row[],
  unavailable: readonly CapabilityUnavailable[],
  options: UnavailableRowsOptions<Row>,
): UnavailableRowsProjection<Row> {
  const result = [...rows];
  const removableKeys = new Set<string>();
  const added: UnavailableRowsProjection<Row>['added'] = [];
  for (const record of unavailable) {
    const label = capabilityUnavailableLabel(record);
    const selection = capabilityUnavailableSelection(record);
    if (label === undefined || selection === null) continue;
    const rowKey = options.rowKey(selection);
    const gone = capabilityUnavailableDisposition(record) === 'gone';
    const index = result.findIndex((candidate) => candidate.key === rowKey);
    if (index !== -1) {
      result[index] = withStatus(result[index], label, gone);
    } else if (options.isSelected(selection)) {
      result.push(
        options.synthesize(
          unlistedRow(record, selection, rowKey, label, gone),
          selection,
        ),
      );
      added.push({ rowKey, selection });
    } else {
      continue;
    }
    removableKeys.add(rowKey);
  }
  return { rows: result, removableKeys, added };
}

function withStatus<Row extends UnavailableStatusRow>(
  row: Row,
  label: string,
  gone: boolean,
): Row {
  const badges = row.badges ?? [];
  return {
    ...row,
    badges: badges.some((badge) => badge.label === label)
      ? badges
      : [...badges, { label, tone: 'neutral' }],
    ...(gone ? { toggleMode: 'unsupported', toggleReason: label } : {}),
  };
}

function unlistedRow(
  record: CapabilityUnavailable,
  selection: CapabilitySelectionRef,
  rowKey: string,
  label: string,
  gone: boolean,
): UnavailableSelectionRow {
  return {
    kind: selection.kind,
    key: rowKey,
    name: record.displayName ?? UNNAMED_KIND_LABEL[record.ref.kind],
    badges: [{ label, tone: gone ? 'warning' : 'neutral' }],
    toggleMode: 'unsupported',
    toggleReason: label,
  };
}

export function UnavailableRemoveAction({
  name,
  label = CAPABILITY_REMOVE_LABEL,
  onRemove,
}: {
  readonly name: string;
  readonly label?: string;
  readonly onRemove: () => void;
}): JSX.Element {
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      onClick={onRemove}
      data-testid="remote-control-plugins-remove-unavailable"
      aria-label={
        label === CAPABILITY_REMOVE_LABEL
          ? `${label} ${name}`
          : `${label}: ${name}`
      }
    >
      {label}
    </Button>
  );
}
