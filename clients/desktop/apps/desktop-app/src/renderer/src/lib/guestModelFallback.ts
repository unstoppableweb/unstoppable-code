import type { ChatModel } from '@canopy/desktop-shared/types';
import {
  resolveGatewayModelEntry,
  resolveModelIdForGatewayId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { resolveGuestAllowedModelForGatewayId } from '@canopy/protocol/models';
import type { ModelRecovery, VisibleModelRowGate } from './modelPickerRowGate';

export interface GuestModelFallback {
  readonly model: ChatModel;
  readonly gatewayId: string;
  readonly label: string;
}

export interface GuestFallbackRow {
  readonly model: ChatModel;
  readonly runtimeModel: ChatModel;
  readonly selectionModel?: ChatModel;
  readonly gate: VisibleModelRowGate;
}

function rowSelection(row: GuestFallbackRow): ChatModel {
  return row.selectionModel ?? row.runtimeModel;
}

function gatewayIdOf(model: ChatModel | undefined): string | undefined {
  return resolveGatewayModelEntry(model)?.gatewayId.trim().toLowerCase();
}

function findCandidateRow(
  gatewayId: string,
  rows: readonly GuestFallbackRow[],
): GuestFallbackRow | undefined {
  const canonicalModel = resolveModelIdForGatewayId(gatewayId);
  if (canonicalModel === undefined) return undefined;
  const matches = rows.filter(
    (row) =>
      row.model === canonicalModel || row.runtimeModel === canonicalModel,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function isUsableNow(gate: VisibleModelRowGate): boolean {
  return gate.kind === 'available';
}

export function resolveGuestModelFallback({
  gatedModel,
  currentModel,
  rows,
}: {
  readonly gatedModel: ChatModel;
  readonly currentModel: ChatModel | undefined;
  readonly rows: readonly GuestFallbackRow[];
}): GuestModelFallback | undefined {
  const gatedGatewayId = gatewayIdOf(gatedModel);
  if (gatedGatewayId === undefined) return undefined;
  const candidate = resolveGuestAllowedModelForGatewayId(gatedGatewayId);
  if (candidate === undefined || candidate.gatewayId === gatedGatewayId)
    return undefined;

  const row = findCandidateRow(candidate.gatewayId, rows);
  if (row === undefined) return undefined;
  if (!isUsableNow(row.gate)) return undefined;

  const model = rowSelection(row);
  if (
    currentModel !== undefined &&
    (currentModel === model ||
      currentModel === row.model ||
      currentModel === row.runtimeModel ||
      gatewayIdOf(currentModel) === candidate.gatewayId)
  )
    return undefined;

  return {
    model,
    gatewayId: candidate.gatewayId,
    label: candidate.label,
  };
}

export type GuestModelFallbackCheck =
  | { readonly kind: 'available'; readonly model: ChatModel }
  | {
      readonly kind: 'recoverable';
      readonly model: ChatModel;
      readonly recovery: ModelRecovery;
    }
  | { readonly kind: 'blocked'; readonly reason?: string };

export function revalidateGuestModelFallback(
  fallback: GuestModelFallback,
  rows: readonly GuestFallbackRow[],
): GuestModelFallbackCheck {
  const row = findCandidateRow(fallback.gatewayId, rows);
  if (row === undefined) return { kind: 'blocked' };
  if (rowSelection(row) !== fallback.model) return { kind: 'blocked' };
  if (row.gate.kind === 'recoverable')
    return {
      kind: 'recoverable',
      model: row.runtimeModel,
      recovery: row.gate.recovery,
    };
  if (row.gate.kind === 'hard-disabled')
    return { kind: 'blocked', reason: row.gate.reason };
  return { kind: 'available', model: fallback.model };
}
