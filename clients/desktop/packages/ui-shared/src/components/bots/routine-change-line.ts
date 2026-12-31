import { isDispatchActionToolName } from '../chat/tool-display';
import {
  BOT_PROPOSAL_CARD_LABELS,
  joinChangedFields,
  type BotProposalCardModel,
} from './bot-proposal-card-model';

/**
 * A Bot's routine change that applied without a card (CAN-9953), as the
 * host's result of the tool call names it: never the new text itself.
 */
export interface RoutineChangeCall {
  readonly undoId: string;
  readonly routineId: string;
  readonly name: string;
  readonly change: 'create' | 'update' | 'pause';
  readonly changed: readonly string[];
}

/** What the line offers, read from the host, and the person's click. */
export interface RoutineChangeLineState {
  /** `open`: only the routine's own settings can turn it back on. */
  readonly state: 'available' | 'open' | 'undone' | null;
  readonly pending: boolean;
  readonly error:
    | 'try_again'
    | 'unavailable'
    | 'undo_changed'
    | 'undo_gone'
    | null;
}

const ACTIONS: readonly unknown[] = [
  'automation.create',
  'automation.update',
  'automation.disable',
];

const FIELD_LABELS: ReadonlyMap<string, string> = new Map([
  ['name', 'name'],
  ['schedule', 'schedule'],
  ['prompt', 'prompt'],
  ['settings', 'settings'],
  ['enabled', 'on or off'],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsed(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * The card-free routine change a successful DispatchAction call made, or
 * null. The host checks the ID belongs to the chat before it undoes anything.
 */
export function readRoutineChangeToolCall(
  toolName: string,
  input: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
  trustedMcpNamespace: string,
): RoutineChangeCall | null {
  if (!result || result.isError) return null;
  // Most calls stop here, before either text is parsed.
  if (!result.output.includes('"appliedWithoutAsking"')) return null;
  if (!isDispatchActionToolName(toolName, { trustedMcpNamespace })) return null;
  const { action } = parsed(input);
  if (!isRecord(action) || !ACTIONS.includes(action.type)) return null;
  const { result: value } = parsed(result.output);
  if (!isRecord(value) || !isRecord(value.activity)) return null;
  const { activity, appliedWithoutAsking: applied } = value;
  if (
    !isRecord(applied) ||
    typeof applied.undoId !== 'string' ||
    typeof activity.id !== 'string' ||
    typeof activity.name !== 'string'
  )
    return null;
  const { change, changed } = applied;
  if (change !== 'create' && change !== 'update' && change !== 'pause')
    return null;
  return {
    undoId: applied.undoId,
    routineId: activity.id,
    name: activity.name,
    change,
    changed: Array.isArray(changed)
      ? changed.filter((field) => typeof field === 'string')
      : [],
  };
}

const LABELS = {
  turnOff: 'Turn off',
  resume: 'Resume',
  open: 'Open routine',
  changed:
    "Changed since, so it wasn't undone. Edit this routine in its settings.",
  failed:
    "Couldn't undo this. Try again, or edit this routine in its settings.",
} as const;

function titleOf({ change, changed, name }: RoutineChangeCall): {
  applied: string;
  undone: string;
} {
  const { appliedPrefix, undonePrefix } = BOT_PROPOSAL_CARD_LABELS;
  if (change === 'create')
    return {
      applied: `${appliedPrefix}new routine ${name}`,
      undone: `Turned off: ${name}`,
    };
  if (change === 'pause')
    return {
      applied: `${appliedPrefix}paused ${name}`,
      undone: `Resumed: ${name}`,
    };
  const fields = joinChangedFields(
    changed.flatMap((field) => FIELD_LABELS.get(field) ?? []),
  );
  return {
    applied: `${appliedPrefix}${fields} for ${name}`,
    undone: `${undonePrefix}${fields} for ${name}`,
  };
}

function messageOf(error: RoutineChangeLineState['error']): string | null {
  switch (error) {
    case null:
      return null;
    case 'undo_changed':
      return LABELS.changed;
    case 'undo_gone':
      return BOT_PROPOSAL_CARD_LABELS.undoGone;
    default:
      return LABELS.failed;
  }
}

/**
 * The one compact line under the tool call: what changed, and the button
 * that takes it back. It is the same note as a Bot change's (CAN-8925).
 */
export function deriveRoutineChangeLineModel(
  call: RoutineChangeCall,
  { state, pending, error }: RoutineChangeLineState,
): BotProposalCardModel {
  const titles = titleOf(call);
  const message = state === 'undone' ? null : messageOf(error);
  const label =
    state === 'open'
      ? LABELS.open
      : call.change === 'create'
        ? LABELS.turnOff
        : call.change === 'pause'
          ? LABELS.resume
          : BOT_PROPOSAL_CARD_LABELS.undo;
  // Refused for good: the button goes until the chat is read again.
  const offered =
    (state === 'available' || state === 'open') &&
    error !== 'undo_changed' &&
    error !== 'undo_gone';
  return {
    phase: 'accepted',
    variant: 'note',
    title: state === 'undone' ? titles.undone : titles.applied,
    glyph: null,
    rows: [],
    summary: null,
    summaryPreview: null,
    notePreview: null,
    message,
    intent: message === null ? 'positive' : 'attention',
    actions: [],
    alwaysAllowHint: null,
    undo: offered
      ? { label, accessibleLabel: `${label}: ${call.name}`, busy: pending }
      : null,
  };
}
