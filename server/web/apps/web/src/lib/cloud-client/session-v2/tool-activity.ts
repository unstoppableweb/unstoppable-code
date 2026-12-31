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

export function toolActivitySourceKey(
  entry: CloudCoreToolActivity,
): string | undefined {
  return partOf(entry).sourceKey;
}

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
