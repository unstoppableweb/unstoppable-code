import { computePressure } from '@canopy/core-runtime/execution/process-tree';
import type {
  CoreExecutionItem,
  CoreExecutionStatus,
} from '@canopy/protocol/canopy-core';
import type {
  ResourceGroupSnapshot,
  ResourceMonitorSnapshot,
  ResourceProcessSnapshot,
} from '@canopy/desktop-shared/types';

const DAEMON_ID_PREFIX = 'daemon:';

export const DAEMON_STATUS_MAX_AGE_MS = 15_000;

function clampCpuPercent(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return Math.min(100, percent);
}

function counts(item: ResourceProcessSnapshot): boolean {
  return !(item.groupId === 'pipelines' && item.kind === 'pipeline-execution');
}

function itemCpu(item: ResourceProcessSnapshot): number {
  if (counts(item)) return item.cpuPercent;
  return (item.children ?? []).reduce(
    (total, child) => total + child.cpuPercent,
    0,
  );
}

interface Metrics {
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
}

const NOTHING: Metrics = { cpuPercent: 0, memoryRssBytes: 0, processCount: 0 };

function metricsOf(item: ResourceProcessSnapshot): Metrics {
  return {
    cpuPercent: item.cpuPercent,
    memoryRssBytes: item.memoryRssBytes,
    processCount: item.processCount,
  };
}

function negate(metrics: Metrics): Metrics {
  return {
    cpuPercent: -metrics.cpuPercent,
    memoryRssBytes: -metrics.memoryRssBytes,
    processCount: -metrics.processCount,
  };
}

function add(into: Metrics, metrics: Metrics): void {
  into.cpuPercent += metrics.cpuPercent;
  into.memoryRssBytes += metrics.memoryRssBytes;
  into.processCount += metrics.processCount;
}

function withoutReported(
  item: ResourceProcessSnapshot,
  reported: (pid: number | undefined) => boolean,
): { item: ResourceProcessSnapshot; removed: Metrics } {
  if (!item.children) return { item, removed: NOTHING };
  const removed = { ...NOTHING };
  const children: ResourceProcessSnapshot[] = [];
  for (const child of item.children) {
    if (reported(child.pid)) {
      add(removed, metricsOf(child));
      continue;
    }
    const pruned = withoutReported(child, reported);
    children.push(pruned.item);
    add(removed, pruned.removed);
  }
  if (
    children.length === item.children.length &&
    children.every((child, index) => child === item.children?.[index])
  )
    return { item, removed: NOTHING };
  const pruned: ResourceProcessSnapshot = {
    ...item,
    cpuPercent: Math.max(0, item.cpuPercent - removed.cpuPercent),
    memoryRssBytes: item.memoryRssBytes - removed.memoryRssBytes,
    processCount: item.processCount - removed.processCount,
    children,
  };
  if (children.length === 0) delete pruned.children;
  return { item: pruned, removed };
}

function daemonRows(items: readonly CoreExecutionItem[]): {
  roots: CoreExecutionItem[];
  rowOf: (item: CoreExecutionItem) => ResourceProcessSnapshot;
} {
  const ids = new Set(items.map((item) => item.id));
  const childrenOf = new Map<string, CoreExecutionItem[]>();
  const roots: CoreExecutionItem[] = [];
  for (const item of items) {
    if (item.parentId !== undefined && ids.has(item.parentId)) {
      const siblings = childrenOf.get(item.parentId) ?? [];
      siblings.push(item);
      childrenOf.set(item.parentId, siblings);
    } else {
      roots.push(item);
    }
  }
  const rowOf = (item: CoreExecutionItem): ResourceProcessSnapshot => {
    const children = (childrenOf.get(item.id) ?? []).map(rowOf);
    return {
      id: `${DAEMON_ID_PREFIX}${item.id}`,
      kind: item.kind,
      groupId: item.groupId,
      label: item.label,
      ...(item.pid !== undefined ? { pid: item.pid } : {}),
      ...(item.ppid !== undefined ? { ppid: item.ppid } : {}),
      ...(item.processGroupId !== undefined
        ? { processGroupId: item.processGroupId }
        : {}),
      cpuPercent: item.cpuPercent,
      memoryRssBytes: item.memoryRssBytes,
      processCount: item.processCount,
      ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
      status: item.status,
      ...(children.length > 0 ? { children } : {}),
    };
  };
  return { roots, rowOf };
}

function isCurrent(daemon: CoreExecutionStatus, now: number): boolean {
  const sampledAt = Date.parse(daemon.sampledAt);
  return (
    daemon.error === undefined &&
    daemon.pressure.level !== 'unknown' &&
    Number.isFinite(sampledAt) &&
    now - sampledAt <= DAEMON_STATUS_MAX_AGE_MS
  );
}

type MergedExecutionStatus = Pick<
  ResourceMonitorSnapshot,
  'cpuPercent' | 'memoryRssBytes' | 'processCount' | 'pressure' | 'groups'
>;

export function mergeDaemonExecutionStatus<
  Snapshot extends MergedExecutionStatus,
>(
  snapshot: Snapshot,
  daemon: CoreExecutionStatus,
  options: { readonly productName: string; readonly now: number },
): Snapshot {
  const daemonItems = daemon.groups.flatMap((group) => group.items);
  if (daemonItems.length === 0 || !isCurrent(daemon, options.now))
    return snapshot;
  const daemonPids = new Set<number>();
  for (const item of daemonItems)
    if (item.pid !== undefined) daemonPids.add(item.pid);

  const reported = (pid: number | undefined): boolean =>
    pid !== undefined && daemonPids.has(pid);
  const groups = new Map<ResourceGroupSnapshot['id'], ResourceGroupSnapshot>();
  for (const group of snapshot.groups) {
    const kept: ResourceProcessSnapshot[] = [];
    const removed = { ...NOTHING };
    let changed = false;
    for (const item of group.items) {
      if (!reported(item.pid)) {
        const pruned = withoutReported(item, reported);
        kept.push(pruned.item);
        add(removed, pruned.removed);
        changed ||= pruned.item !== item;
        continue;
      }
      changed = true;
      if (!counts(item)) continue;
      add(removed, metricsOf(item));
      for (const child of item.children ?? []) {
        if (child.pid === undefined || reported(child.pid)) continue;
        const pruned = withoutReported(child, reported);
        kept.push(pruned.item);
        add(removed, negate(metricsOf(pruned.item)));
      }
    }
    if (!changed) {
      groups.set(group.id, group);
      continue;
    }
    groups.set(group.id, {
      ...group,
      cpuPercent: kept.reduce((total, item) => total + itemCpu(item), 0),
      memoryRssBytes: group.memoryRssBytes - removed.memoryRssBytes,
      processCount: group.processCount - removed.processCount,
      items: kept,
    });
  }

  const { roots, rowOf } = daemonRows(daemonItems);
  for (const group of daemon.groups) {
    const groupRoots = roots.filter((item) => item.groupId === group.id);
    const rows = groupRoots.map((item) => {
      const row = rowOf(item);
      return group.id === 'app' ? { ...row, label: group.label } : row;
    });
    const existing = groups.get(group.id);
    groups.set(
      group.id,
      existing
        ? {
            ...existing,
            cpuPercent: existing.cpuPercent + group.cpuPercent,
            memoryRssBytes: existing.memoryRssBytes + group.memoryRssBytes,
            processCount: existing.processCount + group.processCount,
            items: [...existing.items, ...rows],
          }
        : {
            id: group.id,
            label: group.label,
            cpuPercent: group.cpuPercent,
            memoryRssBytes: group.memoryRssBytes,
            processCount: group.processCount,
            items: rows,
          },
    );
  }

  const merged = Array.from(groups.values(), (group) => ({
    ...group,
    cpuPercent: clampCpuPercent(group.cpuPercent),
    memoryRssBytes: Math.max(0, group.memoryRssBytes),
    processCount: Math.max(0, group.processCount),
  }));
  const memoryRssBytes = merged.reduce(
    (total, group) => total + group.memoryRssBytes,
    0,
  );
  return {
    ...snapshot,
    cpuPercent: clampCpuPercent(
      merged.reduce((total, group) => total + group.cpuPercent, 0),
    ),
    memoryRssBytes,
    processCount: merged.reduce(
      (total, group) => total + group.processCount,
      0,
    ),
    pressure:
      snapshot.pressure.level === 'unknown'
        ? snapshot.pressure
        : computePressure(
            memoryRssBytes,
            true,
            snapshot.pressure,
            options.productName,
          ),
    groups: merged,
  };
}
