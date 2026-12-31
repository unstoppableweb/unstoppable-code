import type {
  AgentArtifactChangedField,
  AgentArtifactReceiptV1,
  AutomationRunArtifactReceiptV1,
  CapabilityItemKind,
  CapabilityReferenceArtifactReceiptV1,
} from '@canopy/protocol/agent-artifacts';
import type { StatusGlyphState } from '../lib/status-glyph';
import { WORKFLOW_ITEM_LABEL } from '../lib/workflow-labels';
import { MODEL_PRESET_LABEL } from '../lib/model-preset-labels';

export type CapabilityTileReceipt = Exclude<
  AgentArtifactReceiptV1,
  { kind: 'pipeline_run' } | { kind: 'github_workflow_run' }
>;

export type CapabilityTileIconKind =
  | 'pipeline'
  | 'skill'
  | 'automation'
  | 'agent'
  | 'plugin'
  | 'mcp-server'
  | 'collection';

export type CapabilityTileTone =
  | 'success'
  | 'info'
  | 'warning'
  | 'danger'
  | 'muted';

export interface CapabilityTileState {
  label: string;
  tone: CapabilityTileTone;
  glyph?: StatusGlyphState;
  detail?: string;
}

export interface CapabilityTileLiveState {
  availability?: 'unknown' | 'available' | 'removed';
  runStatus?: AutomationRunArtifactReceiptV1['status'];
  runDurationMs?: number;
}

export interface CapabilityTileModel {
  iconKind: CapabilityTileIconKind;
  kindLabel: string;
  operationLabel: string;
  kindPhrase: string;
  name: string;
  summary?: string;
  changeSummary?: string;
  sourceLabel?: string;
  state?: CapabilityTileState;
  reason?: string;
  external: boolean;
  removed: boolean;
  removedNote?: string;
}

const CREATE_OPERATION =
  /\.(?:create|create_custom|duplicate|share|share_custom)$/i;
const IMPORT_OPERATION = /\.import_shared$/i;

const ITEM_KIND_LABELS: Record<CapabilityItemKind, string> = {
  skill: 'Skill',
  pipeline: WORKFLOW_ITEM_LABEL,
  automation: WORKFLOW_ITEM_LABEL,
  agent: MODEL_PRESET_LABEL,
  plugin: 'Plugin',
  'mcp-server': 'MCP server',
  collection: 'Collection',
};

const CHANGED_FIELD_LABELS: Record<AgentArtifactChangedField, string> = {
  name: 'name',
  description: 'description',
  enabled: 'enabled state',
  schedule: 'schedule',
  action: 'action',
  ifCommand: 'If Command',
  instructions: 'instructions',
  baseModel: 'model',
  pluginSelections: 'plugins',
  content: 'content',
  shareScope: 'sharing',
};

const RUNNING_STATE: CapabilityTileState = {
  label: 'Running',
  tone: 'info',
  glyph: 'running',
};

const RUN_STATUS: Record<
  AutomationRunArtifactReceiptV1['status'],
  CapabilityTileState
> = {
  running: RUNNING_STATE,
  success: { label: 'Succeeded', tone: 'success', glyph: 'done' },
  failure: { label: 'Failed', tone: 'danger', glyph: 'failed' },
  skipped: { label: 'Skipped', tone: 'warning', glyph: 'cancelled' },
  canceled: { label: 'Canceled', tone: 'muted', glyph: 'cancelled' },
  missed: { label: 'Missed', tone: 'warning', glyph: 'cancelled' },
};

const SKIP_REASONS: Record<
  NonNullable<AutomationRunArtifactReceiptV1['skipReason']>,
  string
> = {
  if_command_exit: 'If Command skipped this run',
  idempotency: 'Already ran for this schedule',
  already_running: 'Previous run still in progress',
  host_unavailable: 'App was not running when this was due',
};

const REFERENCE_STATES: Record<
  CapabilityReferenceArtifactReceiptV1['state'],
  CapabilityTileState | undefined
> = {
  installed: { label: 'Installed', tone: 'muted' },
  available: { label: 'Not installed', tone: 'muted' },
  'needs-auth': { label: 'Needs login', tone: 'warning', glyph: 'needs-you' },
  unknown: undefined,
};

const LOCAL_SOURCE_LABELS: ReadonlySet<string> = new Set([
  'Installed',
  'Local',
]);

const MAX_LISTED_CHANGES = 3;

function mutationLabel(operation: string): string {
  if (operation === 'capability_package.analyze') return 'Checked';
  if (IMPORT_OPERATION.test(operation)) return 'Imported';
  return CREATE_OPERATION.test(operation) ? 'Created' : 'Updated';
}

export function describeCapabilityChangedFields(
  fields: readonly AgentArtifactChangedField[] | undefined,
): string | undefined {
  const labels = [
    ...new Set((fields ?? []).map((field) => CHANGED_FIELD_LABELS[field])),
  ].filter((label): label is string => typeof label === 'string');
  if (labels.length === 0) return undefined;
  const listed = labels.slice(0, MAX_LISTED_CHANGES);
  const remaining = labels.length - listed.length;
  if (remaining > 0) {
    return `Changed ${listed.join(', ')} and ${remaining} more`;
  }
  if (listed.length === 1) return `Changed ${listed[0]}`;
  return `Changed ${listed.slice(0, -1).join(', ')} and ${listed[listed.length - 1]}`;
}

export function formatCapabilityRunDuration(
  durationMs: number | undefined,
): string | undefined {
  if (
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return undefined;
  }
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${Math.max(seconds, durationMs > 0 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} min ${rest} s` : `${minutes} min`;
}

export function capabilityTileStatusText(state: CapabilityTileState): string {
  return state.detail ? `${state.label} · ${state.detail}` : state.label;
}

function lowerFirstWord(label: string): string {
  return /^[A-Z][a-z]/.test(label)
    ? `${label.charAt(0).toLowerCase()}${label.slice(1)}`
    : label;
}

function joinSummary(...parts: Array<string | undefined>): string | undefined {
  const present = parts.filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return present.length > 0 ? present.join(' · ') : undefined;
}

function automationRunModel(
  receipt: AutomationRunArtifactReceiptV1,
  live: CapabilityTileLiveState,
): Omit<CapabilityTileModel, 'external' | 'removed' | 'kindPhrase'> {
  const status =
    live.runStatus &&
    !(receipt.status !== 'running' && live.runStatus === 'running')
      ? live.runStatus
      : receipt.status;
  const durationMs =
    status === receipt.status
      ? (receipt.durationMs ?? live.runDurationMs)
      : live.runDurationMs;
  const duration =
    status === 'running' ? undefined : formatCapabilityRunDuration(durationMs);
  const trigger =
    receipt.trigger === 'manual'
      ? 'Manual run'
      : receipt.trigger === 'catch_up'
        ? 'Catch-up run'
        : 'Scheduled run';
  return {
    iconKind: 'automation',
    kindLabel: 'Scheduled run',
    operationLabel: 'Triggered',
    name: receipt.name,
    summary: joinSummary(
      trigger,
      status === 'skipped' && receipt.skipReason
        ? SKIP_REASONS[receipt.skipReason]
        : undefined,
      duration,
    ),
    state:
      status === 'running' && live.runStatus === undefined
        ? { label: 'Started', tone: 'muted' }
        : duration
          ? { ...RUN_STATUS[status], detail: duration }
          : RUN_STATUS[status],
  };
}

function baseModel(
  receipt: CapabilityTileReceipt,
  live: CapabilityTileLiveState,
): Omit<CapabilityTileModel, 'external' | 'removed' | 'kindPhrase'> {
  switch (receipt.kind) {
    case 'pipeline':
      return {
        iconKind: 'pipeline',
        kindLabel: WORKFLOW_ITEM_LABEL,
        operationLabel: mutationLabel(receipt.operation),
        name: receipt.name,
        summary:
          receipt.description ||
          `${receipt.jobCount} jobs · ${receipt.stepCount} steps`,
        ...(receipt.enabled
          ? {}
          : { state: { label: 'Disabled', tone: 'muted' as const } }),
      };
    case 'skill':
      return {
        iconKind: 'skill',
        kindLabel: 'Skill',
        operationLabel: mutationLabel(receipt.operation),
        name: receipt.name,
        ...(receipt.description ? { summary: receipt.description } : {}),
        ...(receipt.source === 'shared' ? { sourceLabel: 'Shared' } : {}),
      };
    case 'automation':
      return {
        iconKind: 'automation',
        kindLabel: WORKFLOW_ITEM_LABEL,
        operationLabel: mutationLabel(receipt.operation),
        name: receipt.name,
        summary: joinSummary(
          receipt.enabled ? 'Enabled' : 'Disabled',
          receipt.schedule,
        ),
        ...(receipt.running ? { state: RUNNING_STATE } : {}),
      };
    case 'automation_run':
      return automationRunModel(receipt, live);
    case 'agent':
      return {
        iconKind: 'agent',
        kindLabel: MODEL_PRESET_LABEL,
        operationLabel: mutationLabel(receipt.operation),
        name: receipt.name,
        ...(receipt.description || receipt.model
          ? { summary: receipt.description || receipt.model }
          : {}),
        ...(receipt.source === 'shared' ? { sourceLabel: 'Shared' } : {}),
      };
    case 'capability_reference': {
      const state = REFERENCE_STATES[receipt.state];
      return {
        iconKind: receipt.itemKind,
        kindLabel: ITEM_KIND_LABELS[receipt.itemKind],
        operationLabel:
          receipt.relation === 'recommended' ? 'Recommended' : 'Found',
        name: receipt.name,
        ...(receipt.description ? { summary: receipt.description } : {}),
        ...(LOCAL_SOURCE_LABELS.has(receipt.sourceLabel)
          ? {}
          : { sourceLabel: receipt.sourceLabel }),
        ...(state ? { state } : {}),
        ...(receipt.reason ? { reason: receipt.reason } : {}),
      };
    }
  }
}

export function capabilityTileModel(
  receipt: CapabilityTileReceipt,
  live: CapabilityTileLiveState = {},
): CapabilityTileModel {
  const model = baseModel(receipt, live);
  const kindPhrase =
    receipt.kind === 'capability_reference' || receipt.kind === 'automation_run'
      ? model.kindLabel
      : `${model.operationLabel} ${lowerFirstWord(model.kindLabel)}`;
  const external =
    receipt.kind === 'capability_reference' &&
    receipt.navigationTarget.kind === 'external_url';
  const removed = live.availability === 'removed';
  const changeSummary =
    receipt.kind === 'capability_reference' || receipt.kind === 'automation_run'
      ? undefined
      : describeCapabilityChangedFields(receipt.changedFields);
  const removedState =
    removed && receipt.kind !== 'automation_run'
      ? { state: { label: 'Removed', tone: 'muted' as const } }
      : {};
  return {
    ...model,
    kindPhrase,
    ...(changeSummary ? { changeSummary } : {}),
    ...removedState,
    ...(removed && receipt.kind === 'automation_run'
      ? { removedNote: 'Workflow deleted' }
      : {}),
    external,
    removed,
  };
}

export function isCapabilityTileReceipt(
  receipt: AgentArtifactReceiptV1,
): receipt is CapabilityTileReceipt {
  return (
    receipt.kind !== 'pipeline_run' && receipt.kind !== 'github_workflow_run'
  );
}
