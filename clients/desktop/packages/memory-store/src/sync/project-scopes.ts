import type { MemoryScopeRef } from '@canopy/protocol/memory-sync';

export type ProjectMemoryScopeRef = Extract<
  MemoryScopeRef,
  { kind: 'project' }
>;

export interface WorkspaceMemoryBinding {
  workspaceId: string;
  unreadable: boolean;
  privateMemory: boolean;
  binding: {
    projectId: string;
    accountId: string;
    detached: boolean;
    moved: boolean;
  } | null;
}

export type ProjectMemoryScopeMode = 'sync' | 'device_only' | 'stopped';

export type ProjectMemoryScopeReason =
  | 'private_memory'
  | 'detached'
  | 'moved'
  | null;

export interface ProjectMemoryScopeTarget {
  scope: ProjectMemoryScopeRef;
  workspaceId: string;
  mode: ProjectMemoryScopeMode;
  reason: ProjectMemoryScopeReason;
}

export function projectMemoryScope(projectId: string): ProjectMemoryScopeRef {
  return { kind: 'project', projectId };
}

function targetFor(
  workspace: WorkspaceMemoryBinding,
  projectId: string,
): ProjectMemoryScopeTarget {
  const binding = workspace.binding;
  const scope = projectMemoryScope(projectId);
  if (binding?.detached === true) {
    return {
      scope,
      workspaceId: workspace.workspaceId,
      mode: 'stopped',
      reason: 'detached',
    };
  }
  if (binding?.moved === true) {
    return {
      scope,
      workspaceId: workspace.workspaceId,
      mode: 'stopped',
      reason: 'moved',
    };
  }
  if (workspace.privateMemory) {
    return {
      scope,
      workspaceId: workspace.workspaceId,
      mode: 'device_only',
      reason: 'private_memory',
    };
  }
  return {
    scope,
    workspaceId: workspace.workspaceId,
    mode: 'sync',
    reason: null,
  };
}

export class ProjectMemoryScopeDirectory {
  private readonly workspaces = new Map<string, WorkspaceMemoryBinding>();

  constructor(
    private readonly onChange: (
      workspaceIds: readonly string[],
      projectIds: readonly string[],
    ) => void = (): void => undefined,
  ) {}

  replaceAll(workspaces: readonly WorkspaceMemoryBinding[]): void {
    const next = new Map(workspaces.map((entry) => [entry.workspaceId, entry]));
    const changed = new Set<string>();
    const projects = new Set<string>();
    const note = (
      workspaceId: string,
      left: WorkspaceMemoryBinding | undefined,
      right: WorkspaceMemoryBinding | undefined,
    ): void => {
      if (sameEntry(left, right)) return;
      changed.add(workspaceId);
      for (const projectId of [
        left?.binding?.projectId,
        right?.binding?.projectId,
      ]) {
        if (projectId !== undefined) projects.add(projectId);
      }
    };
    for (const [workspaceId, entry] of this.workspaces) {
      note(workspaceId, entry, next.get(workspaceId));
    }
    for (const [workspaceId, entry] of next) {
      note(workspaceId, this.workspaces.get(workspaceId), entry);
    }
    this.workspaces.clear();
    for (const [workspaceId, entry] of next)
      this.workspaces.set(workspaceId, entry);
    if (changed.size > 0) this.onChange([...changed], [...projects]);
  }

  update(workspaceId: string, entry: WorkspaceMemoryBinding | null): void {
    const previous = this.workspaces.get(workspaceId);
    if (entry === null) this.workspaces.delete(workspaceId);
    else this.workspaces.set(workspaceId, entry);
    if (sameEntry(previous, entry ?? undefined)) return;
    const projects = new Set<string>();
    for (const projectId of [
      previous?.binding?.projectId,
      entry?.binding?.projectId,
    ]) {
      if (projectId !== undefined) projects.add(projectId);
    }
    this.onChange([workspaceId], [...projects]);
  }

  workspaceIds(): string[] {
    return [...this.workspaces.keys()];
  }

  projectFor(
    accountId: string,
    workspaceId: string,
  ): ProjectMemoryScopeRef | null {
    const entry = this.workspaces.get(workspaceId);
    const projectId = this.boundProjectId(accountId, entry);
    if (entry === undefined || projectId === null) return null;
    return this.boundWorkspaces(accountId, projectId).length === 1
      ? projectMemoryScope(projectId)
      : null;
  }

  workspaceFor(accountId: string, projectId: string): string | null {
    const bound = this.boundWorkspaces(accountId, projectId);
    return bound.length === 1 ? (bound[0]?.workspaceId ?? null) : null;
  }

  targets(accountId: string): ProjectMemoryScopeTarget[] {
    const byProject = new Map<string, WorkspaceMemoryBinding[]>();
    for (const entry of this.workspaces.values()) {
      const projectId = this.boundProjectId(accountId, entry);
      if (projectId === null) continue;
      byProject.set(projectId, [...(byProject.get(projectId) ?? []), entry]);
    }
    const targets: ProjectMemoryScopeTarget[] = [];
    for (const [projectId, bound] of byProject) {
      const [only, ...others] = bound;
      if (only !== undefined && others.length === 0) {
        targets.push(targetFor(only, projectId));
      }
    }
    return targets.sort((left, right) =>
      left.scope.projectId.localeCompare(right.scope.projectId),
    );
  }

  private boundProjectId(
    accountId: string,
    entry: WorkspaceMemoryBinding | undefined,
  ): string | null {
    if (entry === undefined || entry.unreadable || entry.binding === null)
      return null;
    return entry.binding.accountId === accountId
      ? entry.binding.projectId
      : null;
  }

  private boundWorkspaces(
    accountId: string,
    projectId: string,
  ): WorkspaceMemoryBinding[] {
    return [...this.workspaces.values()].filter(
      (entry) => this.boundProjectId(accountId, entry) === projectId,
    );
  }
}

function sameEntry(
  left: WorkspaceMemoryBinding | undefined,
  right: WorkspaceMemoryBinding | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.unreadable === right.unreadable &&
    left.privateMemory === right.privateMemory &&
    left.binding?.projectId === right.binding?.projectId &&
    left.binding?.accountId === right.binding?.accountId &&
    left.binding?.detached === right.binding?.detached &&
    left.binding?.moved === right.binding?.moved
  );
}
