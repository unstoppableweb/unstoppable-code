import {
  parseWireFrame,
  type CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';

function partOf(entry: CloudCoreToolActivity): {
  readonly toolCallId?: string;
  readonly sourceKey?: string;
} {
  return entry.kind === 'call' ? entry.call : entry.result;
}

/**
 * Identity of one tool event within a turn. Codex numbers its calls
 * `item_1`, `item_2`, … and restarts every turn, so a bare `toolCallId` is not
 * unique across a session and the turn's `sourceKey` has to be part of it.
 */
function keyOf(entry: CloudCoreToolActivity): string | undefined {
  const { toolCallId, sourceKey } = partOf(entry);
  return toolCallId === undefined
    ? undefined
    : `${entry.kind}\u0000${sourceKey ?? ''}\u0000${toolCallId}`;
}

function withSourceKey(
  entry: CloudCoreToolActivity,
  sourceKey: string,
): CloudCoreToolActivity {
  return entry.kind === 'call'
    ? { kind: 'call', call: { ...entry.call, sourceKey } }
    : { kind: 'result', result: { ...entry.result, sourceKey } };
}

/**
 * Resolve a live `tool.call` / `tool.result` frame into turn-scoped activity.
 * Frames that carry no `sourceKey` take the running execution's, since a live
 * tool frame always belongs to the turn that is streaming. A frame that still
 * has no turn or no `toolCallId` cannot be correlated and is left to the
 * durable snapshot.
 */
export function liveToolActivity(
  event: 'tool.call' | 'tool.result',
  payload: unknown,
  runningSourceKey: string | undefined,
): CloudCoreToolActivity | undefined {
  const frame = parseWireFrame(event, payload);
  const entry: CloudCoreToolActivity | undefined =
    frame.type === 'tool.call'
      ? { kind: 'call', call: frame.call }
      : frame.type === 'tool.result'
        ? { kind: 'result', result: frame.result }
        : undefined;
  if (entry === undefined) return undefined;
  const { toolCallId, sourceKey } = partOf(entry);
  const resolvedSourceKey = sourceKey ?? runningSourceKey;
  if (toolCallId === undefined || resolvedSourceKey === undefined) {
    return undefined;
  }
  return sourceKey === undefined
    ? withSourceKey(entry, resolvedSourceKey)
    : entry;
}

/** Record one live event; a repeat of the same event replaces the earlier one. */
export function appendToolActivity(
  activity: readonly CloudCoreToolActivity[],
  entry: CloudCoreToolActivity,
): readonly CloudCoreToolActivity[] {
  const key = keyOf(entry);
  const index =
    key === undefined
      ? -1
      : activity.findIndex((candidate) => keyOf(candidate) === key);
  if (index < 0) return [...activity, entry];
  const next = [...activity];
  next[index] = entry;
  return next;
}

/** The turn a tool event belongs to, when it names one. */
export function toolActivitySourceKey(
  entry: CloudCoreToolActivity,
): string | undefined {
  return partOf(entry).sourceKey;
}

/**
 * Add an earlier session's durable tool events, from the first history page
 * into it (REG-3022 C3), to what the state holds. Events with no call id
 * (only a turn) are kept too, once.
 */
export function mergeHistoryToolActivity(
  current: readonly CloudCoreToolActivity[],
  page: readonly CloudCoreToolActivity[],
): readonly CloudCoreToolActivity[] {
  const identity = (entry: CloudCoreToolActivity): string =>
    keyOf(entry) ?? `unkeyed\u0000${JSON.stringify(entry)}`;
  const known = new Set(current.map(identity));
  const added = page.filter((entry) => {
    const id = identity(entry);
    if (known.has(id)) return false;
    known.add(id);
    return true;
  });
  return added.length === 0 ? current : [...current, ...added];
}

/**
 * Adopt a durable history read. Durable rows are authoritative and ordered;
 * live events it does not contain yet (a turn still streaming when the
 * snapshot was taken) are kept after it.
 */
export function mergeDurableToolActivity(
  durable: readonly CloudCoreToolActivity[],
  current: readonly CloudCoreToolActivity[],
): readonly CloudCoreToolActivity[] {
  const durableKeys = new Set(
    durable.flatMap((entry) => {
      const key = keyOf(entry);
      return key === undefined ? [] : [key];
    }),
  );
  const liveOnly = current.filter((entry) => {
    const key = keyOf(entry);
    return key !== undefined && !durableKeys.has(key);
  });
  return liveOnly.length === 0 ? durable : [...durable, ...liveOnly];
}
