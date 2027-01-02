import type {
  ChatRuntimeState,
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  inputRowsHoldEgress,
  requestHoldsEgress,
} from '@canopy/agent-transcript/chat-state/input-egress';
import { CHAT_TURN_MAX_INPUT_IDS } from '@canopy/agent-transcript/turn';
import {
  carryBotModeOrigins,
  type BotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import type { BotId } from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import {
  chatInputOrigins,
  isUnrecordedMessage,
  isUnrecordedRequest,
  isUnrecordedRow,
  messageOrigins,
  requestOrigins,
  UNPLACEABLE,
} from './chat-input-delivery-state';

export type TurnBotModeOrigins =
  | {
      readonly kind: 'set';
      readonly origins: BotModeOrigins;
      readonly unrecorded?: true;
    }
  | { readonly kind: 'floor'; readonly egress?: 'held' };

export const TURN_BOT_MODE_FLOOR: TurnBotModeOrigins = Object.freeze({
  kind: 'floor',
});

export const TURN_BOT_MODE_EGRESS_HELD: TurnBotModeOrigins = Object.freeze({
  kind: 'floor',
  egress: 'held',
});

export function tabHoldsEgress(tab: PersistedChatTab): boolean {
  return (
    inputRowsHoldEgress(tab) ||
    tab.messages.some(({ watcherFired }) => watcherHoldsEgress(watcherFired))
  );
}

const TURN_INPUT_IDS_MAX = CHAT_TURN_MAX_INPUT_IDS;

export function asTurnOrigins(
  origins: readonly BotId[] | null,
  unrecorded = false,
): TurnBotModeOrigins {
  if (origins === null) return TURN_BOT_MODE_FLOOR;
  const carried = carryBotModeOrigins(origins, undefined);
  return carried.ok
    ? {
        kind: 'set',
        origins: carried.origins,
        ...(unrecorded && { unrecorded: true as const }),
      }
    : TURN_BOT_MODE_FLOOR;
}

export function joiningMessageOrigins(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
): TurnBotModeOrigins {
  const origins = requestOrigins(request);
  const named = asTurnOrigins(
    origins === UNPLACEABLE ? null : origins,
    isUnrecordedRequest(request),
  );
  return named.kind === 'floor' &&
    (requestHoldsEgress(request) || tabHoldsEgress(tab))
    ? TURN_BOT_MODE_EGRESS_HELD
    : named;
}

export type TurnOriginsRuntime = Pick<ChatRuntimeState, 'turn' | 'activeTurn'>;

function hasOwnInputs(record: {
  readonly userMessageId?: string;
  readonly inputIds?: readonly string[];
}): boolean {
  return (
    record.userMessageId !== undefined || (record.inputIds?.length ?? 0) > 0
  );
}

function addAll(target: Set<string>, ids: readonly string[]): boolean {
  const size = target.size;
  for (const id of ids) target.add(id);
  return target.size !== size;
}

export interface TurnOriginsOptions {
  readonly withoutActingBot?: boolean;
  readonly everyInputRead?: boolean;
}

export function turnBotModeOrigins(
  runtime: TurnOriginsRuntime | undefined,
  tab: PersistedChatTab | undefined,
  options: TurnOriginsOptions = {},
): TurnBotModeOrigins {
  if (tab === undefined) return TURN_BOT_MODE_FLOOR;
  const placed = placedTurnOrigins(runtime, tab);
  const read =
    placed !== UNPLACEABLE && placed !== INPUT_GONE
      ? asTurnOrigins(placed?.origins ?? null, placed?.unrecorded)
      : options.withoutActingBot === true &&
          !(placed === INPUT_GONE && options.everyInputRead === true)
        ? asTurnOrigins(
            chatOrigins(tab),
            placed === INPUT_GONE || chatHasUnrecordedInput(tab),
          )
        : TURN_BOT_MODE_FLOOR;
  return read.kind === 'floor' && tabHoldsEgress(tab)
    ? TURN_BOT_MODE_EGRESS_HELD
    : read;
}

function chatOrigins(tab: PersistedChatTab): BotId[] | null {
  return chatInputOrigins({
    rows: tab.inputDelivery?.rows ?? [],
    queued: [],
    messages: tab.messages,
  });
}

function chatHasUnrecordedInput(tab: PersistedChatTab): boolean {
  return (
    (tab.inputDelivery?.rows ?? []).some(isUnrecordedRow) ||
    tab.messages.some(isUnrecordedMessage)
  );
}

const INPUT_GONE = 'input_gone';

export interface PlacedOrigins {
  readonly origins: readonly BotId[];
  readonly unrecorded: boolean;
}

export function lastTurnForOrigins(
  runtime: TurnOriginsRuntime | undefined,
): NonNullable<TurnOriginsRuntime['turn']>['lastEnded'] {
  const host = runtime?.activeTurn;
  const turn = runtime?.turn;
  const last = turn?.lastEnded;
  if (!host || !turn || !last || turn.current) return last;
  if (
    last.userMessageId === host.userMessageId ||
    last.inputIds?.includes(host.userMessageId) ||
    turn.background.native.some((task) => task.spawnedByTurnId === last.id)
  )
    return last;
  const afterAmbient =
    isSlackAmbientMessageId(last.userMessageId) &&
    !isSlackAmbientMessageId(host.userMessageId);
  const boundary = afterAmbient
    ? last.startedAtMs
    : (last.endedAtMs ?? last.startedAtMs);
  return boundary <= host.startedAt ? undefined : last;
}

function placedTurnOrigins(
  runtime: TurnOriginsRuntime | undefined,
  tab: PersistedChatTab,
): PlacedOrigins | null | typeof UNPLACEABLE | typeof INPUT_GONE {
  const current = runtime?.turn?.current;
  const last = lastTurnForOrigins(runtime);
  const background = runtime?.turn?.background.native ?? [];
  const endedInputs = new Map(runtime?.turn?.endedTurnInputs ?? []);
  let unplaceable = false;
  let inputGone = false;
  const records = [current];
  const starters: string[] = [];
  if (current !== undefined && !hasOwnInputs(current)) {
    if (current.startedByTurnId === undefined) return null;
    if (current.startedByTurnId === last?.id) records.push(last);
    else starters.push(current.startedByTurnId);
  } else if (
    current === undefined ||
    (last !== undefined &&
      background.some((task) => task.spawnedByTurnId === last.id))
  )
    records.push(last);
  if (
    last !== undefined &&
    last !== current &&
    records.includes(last) &&
    !hasOwnInputs(last) &&
    last.startedByTurnId !== undefined &&
    last.startedByTurnId !== current?.id
  )
    starters.push(last.startedByTurnId);
  const ids = new Set<string>();
  const keptOnly = new Set<string>();
  const known = new Set(records.map((record) => record?.id));
  const placeEnded = (turnId: string): void => {
    if (known.has(turnId)) return;
    const inputs = endedInputs.get(turnId);
    if (inputs === undefined) {
      unplaceable = true;
      return;
    }
    known.add(turnId);
    if (inputs.length >= TURN_INPUT_IDS_MAX) unplaceable = true;
    for (const id of inputs) if (!ids.has(id)) keptOnly.add(id);
    addAll(ids, inputs);
  };
  for (const starter of starters) placeEnded(starter);
  for (const task of background) {
    if (task.spawnedByTurnId === undefined) return null;
    placeEnded(task.spawnedByTurnId);
  }
  for (const record of records) {
    if (record === undefined) continue;
    const inputIds = record.inputIds ?? [];
    if (inputIds.length >= TURN_INPUT_IDS_MAX) unplaceable = true;
    addAll(ids, inputIds);
    if (record.userMessageId !== undefined) ids.add(record.userMessageId);
    for (const id of inputIds) keptOnly.delete(id);
    if (record.userMessageId !== undefined)
      keptOnly.delete(record.userMessageId);
  }
  const active = runtime?.activeTurn?.userMessageId;
  if (active !== undefined) {
    ids.add(active);
    keptOnly.delete(active);
  }
  if (ids.size === 0) return unplaceable ? UNPLACEABLE : null;
  const rows = tab.inputDelivery?.rows ?? [];
  for (let added = true; added;) {
    added = false;
    for (const [id, entry] of Object.entries(tab.interruptedTurns ?? {}))
      if (entry.resumedBy !== undefined && ids.has(entry.resumedBy))
        added = addAll(ids, [id]) || added;
    for (const inputs of Object.values(tab.rootTurnInputIds ?? {}))
      if (inputs.some((id) => ids.has(id)))
        added = addAll(ids, inputs) || added;
    for (const row of rows)
      if (
        row.attempts.some(
          (attempt) =>
            attempt.rootUserMessageId !== undefined &&
            ids.has(attempt.rootUserMessageId),
        )
      )
        added = addAll(ids, [row.id]) || added;
  }
  const union: BotId[] = [];
  let unrecorded = false;
  for (const id of ids) {
    if (isSlackAmbientMessageId(id)) return null;
    const row = rows.find((candidate) => candidate.id === id);
    const message = tab.messages.find((candidate) => candidate.id === id);
    unrecorded ||=
      (row !== undefined && isUnrecordedRow(row)) ||
      (message !== undefined && isUnrecordedMessage(message));
    if (row === undefined) {
      if (message === undefined && keptOnly.has(id)) {
        inputGone = true;
        continue;
      }
      if (message === undefined) return null;
      const origins = messageOrigins(message);
      if (origins === null) return null;
      union.push(...origins);
      continue;
    }
    for (const request of [
      row.payload,
      ...row.attempts.map((attempt) => attempt.payloadSnapshot),
    ]) {
      const origins = requestOrigins(request);
      if (origins === null) return null;
      if (origins === UNPLACEABLE) unplaceable = true;
      else union.push(...origins);
    }
  }
  if (inputGone) return INPUT_GONE;
  return unplaceable ? UNPLACEABLE : { origins: union, unrecorded };
}
