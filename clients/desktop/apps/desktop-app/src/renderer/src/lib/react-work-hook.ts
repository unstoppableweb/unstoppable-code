/**
 * E2E-only React work counters for the desktop performance harness.
 *
 * React reports every commit to `__REACT_DEVTOOLS_GLOBAL_HOOK__` if one
 * exists when `react-dom` loads. This module installs a minimal hook that
 * counts commits and the fibers that performed work in each (React sets the
 * `PerformedWork` flag on a component fiber whose render function ran), and
 * exposes `window.__CANOPY_REACT_WORK__` so the harness can read and reset
 * the counts.
 *
 * It is never imported by the renderer bundle. E2E builds inject it as a
 * classic inline script ahead of the module entry (see
 * `apps/desktop-app/src/main/build/renderer-react-work-hook.ts`): a preload
 * runs in an isolated world `react-dom` cannot see, and a module import would
 * run after the vendor chunk. Production builds never inject it, the
 * `__CANOPY_E2E__` guard compiles the installer to a no-op, and the
 * production renderer build fails if its output installs a hook.
 */

/** React's `PerformedWork` fiber flag (`ReactFiberFlags`). */
const PERFORMED_WORK = 0b1;

const DEVTOOLS_HOOK_KEY = '__REACT_DEVTOOLS_GLOBAL_HOOK__';

export interface ReactWorkCounters {
  commits: number;
  performedWorkFibers: number;
}

export interface ReactWorkMilestones {
  /**
   * `performance.now()` at the page's first commit: the J1 journey's React
   * mount milestone. Page-lifetime, so a counter reset keeps it.
   */
  firstCommitAtMs?: number;
  rendererPreferencesReadyAtMs?: number;
  appPreferencesAppliedAtMs?: number;
  homePageImportStartAtMs?: number;
  homePageImportDoneAtMs?: number;
  homeSurfaceImportStartAtMs?: number;
  homeSurfaceImportDoneAtMs?: number;
}

export interface ReactWorkSnapshot {
  /** Changes on every reset and page load, so resets are detectable. */
  generation: string;
  counters: ReactWorkCounters;
  milestones: ReactWorkMilestones;
}

export interface ReactWorkQuery {
  beginAction(id: string): string;
  endAction(id: string): RenderAction | undefined;
  markStartup(
    name: Exclude<keyof ReactWorkMilestones, 'firstCommitAtMs'>,
  ): void;
  snapshot(): ReactWorkSnapshot;
  reset(): ReactWorkSnapshot;
}

declare global {
  interface Window {
    __CANOPY_REACT_WORK__?: ReactWorkQuery;
  }
}

export interface ReactWorkDevtoolsHook {
  readonly supportsFiber: true;
  readonly isDisabled: false;
  inject(internals: unknown): number;
  onCommitFiberRoot(...args: unknown[]): void;
}

interface FiberLike extends Record<string, unknown> {
  flags: number;
  child: unknown;
  sibling: unknown;
  alternate: unknown;
}

class Counts {
  mounts = 0;
  updates = 0;
}
class Component extends Counts {
  reasons: Record<string, number> = {};
}
class Summary extends Counts {
  byComponent: Record<string, Component> = {};

  constructor() {
    super();
    Object.setPrototypeOf(this.byComponent, null);
  }
}
class RenderAction extends Summary {
  status = 'complete';
  commits = 0;
  inspected = 0;
  truncated = false;
  omittedComponents = 0;
  commitDetails: (Summary & { ordinal: number })[] = [];
  id = '';
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function componentName(fiber: FiberLike): string {
  const types = [fiber.elementType, fiber.type];
  const inner = types
    .filter(object)
    .flatMap((type) => [type.type, type.render]);
  let fallback = '';
  for (const type of types.concat(inner)) {
    if (!object(type) && typeof type !== 'function') continue;
    const name = 'displayName' in type && type.displayName;
    if (typeof name === 'string' && name) return name;
    if (typeof type === 'function') fallback ||= type.name;
  }
  return fallback || '(anonymous)';
}

function inputs(now: FiberLike, old: FiberLike, reasons: Set<string>): boolean {
  let truncated = false;
  const current = now.memoizedProps,
    prior = old.memoizedProps;
  if (!object(current) || !object(prior)) reasons.add('unknown');
  else if (current !== prior) {
    for (const left of [current, prior]) {
      const right = left === current ? prior : current;
      let entries = 0;
      for (const key in left) {
        const before = Object.getOwnPropertyDescriptor(left, key);
        if (!before) continue;
        if (++entries > 64) break;
        const after = Object.getOwnPropertyDescriptor(right, key);
        if (!after?.enumerable) reasons.add('props');
        else if (!('value' in before && 'value' in after))
          reasons.add('unknown');
        else if (!Object.is(before.value, after.value)) reasons.add('props');
      }
      truncated ||= entries > 64;
    }
  }
  for (const reason of ['hookSlot', 'context']) {
    const context = reason === 'context';
    const source = (node: FiberLike): unknown => {
      if (!context) return node.memoizedState;
      const deps = node.dependencies;
      return object(deps) ? deps.firstContext : deps;
    };
    let left = source(now),
      right = source(old);
    if (!context && now.tag === 1) {
      if (!('memoizedState' in now && 'memoizedState' in old))
        reasons.add('unknown');
      else if (!Object.is(left, right)) reasons.add('classState');
      continue;
    }
    const key = context ? 'memoizedValue' : 'memoizedState';
    let entries = 0;
    while (left !== null || right !== null) {
      if (++entries > 64) break;
      if (
        !object(left) ||
        !object(right) ||
        !(key in left && key in right) ||
        (context && (!left.context || left.context !== right.context))
      ) {
        reasons.add('unknown');
        break;
      }
      if (!Object.is(left[key], right[key])) reasons.add(reason);
      left = left.next;
      right = right.next;
    }
    truncated ||= entries > 64;
  }
  if (truncated) reasons.add('unknown');
  else if (!reasons.size) reasons.add('noObservedChange');
  return truncated;
}

const componentTags = new Set<unknown>([0, 1, 11, 15]);
const MAX_COMPONENTS_PER_COMMIT = 4096;

interface CommitFiberBuffer {
  fibers: FiberLike[];
  overflow: boolean;
}

function recordCommit(open: RenderAction[], buffer: CommitFiberBuffer): void {
  for (const action of open) {
    action.truncated ||= buffer.overflow;
    if (++action.commits <= 256)
      action.commitDetails.push({ ...new Summary(), ordinal: action.commits });
    else action.truncated = true;
  }
  for (const fiber of buffer.fibers) {
    open = open.filter((action) => {
      if (action.inspected < 100_000) return true;
      action.truncated = true;
      return false;
    });
    if (!open.length) break;
    const phase = fiber.alternate === null ? 'mounts' : 'updates';
    const previous = isFiberLike(fiber.alternate) ? fiber.alternate : null;
    const fullName = componentName(fiber),
      name = fullName.slice(0, 80);
    const reasons = new Set<string>();
    const truncated =
      (previous && inputs(fiber, previous, reasons)) || fullName.length > 80;
    if (!previous && phase === 'updates') reasons.add('unknown');
    for (const action of open) {
      action.inspected++;
      action.truncated ||= truncated;
      for (const target of [action, action.commitDetails[action.commits - 1]]) {
        if (!target) continue;
        const row = (target.byComponent[name] ??= new Component());
        if (previous || phase === 'mounts') {
          target[phase]++;
          row[phase]++;
        }
        for (const reason of reasons)
          row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
      }
    }
  }
}

function isFiberLike(value: unknown): value is FiberLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'flags' in value &&
    typeof value.flags === 'number' &&
    'child' in value &&
    'sibling' in value &&
    'alternate' in value
  );
}

/**
 * Fibers in a committed root that performed work in that commit. A child list
 * shared with the previous commit belongs to a subtree React reused without
 * rendering, whose flags describe an earlier commit, so it is skipped.
 */
export function countPerformedWorkFibers(
  root: unknown,
  performed?: CommitFiberBuffer,
): number {
  const current: unknown =
    typeof root === 'object' && root !== null && 'current' in root
      ? root.current
      : null;
  if (!isFiberLike(current)) return 0;
  let count = 0;
  const pending: FiberLike[] = [current];
  for (let fiber = pending.pop(); fiber; fiber = pending.pop()) {
    if ((fiber.flags & PERFORMED_WORK) !== 0) {
      count += 1;
      if (performed && !performed.overflow && componentTags.has(fiber.tag)) {
        if (performed.fibers.length < MAX_COMPONENTS_PER_COMMIT)
          performed.fibers.push(fiber);
        else performed.overflow = true;
      }
    }
    if (isFiberLike(fiber.alternate) && fiber.child === fiber.alternate.child)
      continue;
    for (
      let child: unknown = fiber.child;
      isFiberLike(child);
      child = child.sibling
    ) {
      pending.push(child);
    }
  }
  return count;
}

export function createReactWorkHook(
  now: () => number = (): number => performance.now(),
): {
  hook: ReactWorkDevtoolsHook;
  query: ReactWorkQuery;
} {
  const installation = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2)}`;
  let resets = 0;
  let occurrence = 0;
  let actions: Map<string, RenderAction> | undefined;
  let commits = 0;
  let performedWorkFibers = 0;
  let renderers = 0;
  const milestones: ReactWorkMilestones = {};
  const snapshot = (): ReactWorkSnapshot => ({
    generation: `${installation}:${resets}`,
    counters: { commits, performedWorkFibers },
    milestones: { ...milestones },
  });
  return {
    hook: {
      supportsFiber: true,
      isDisabled: false,
      inject: (): number => {
        renderers += 1;
        return renderers;
      },
      onCommitFiberRoot: (...args: unknown[]): void => {
        milestones.firstCommitAtMs ??= now();
        commits += 1;
        const performed: CommitFiberBuffer | undefined = actions?.size
          ? { fibers: [], overflow: false }
          : undefined;
        performedWorkFibers += countPerformedWorkFibers(args[1], performed);
        // Both counters are complete here. React catches hook errors and logs once in development.
        if (!performed || !actions) return;
        const open = [...actions.values()];
        try {
          recordCommit(open, performed);
        } catch (error) {
          for (const action of open) action.status = 'partial';
          throw error;
        }
      },
    },
    query: {
      beginAction: (id): string => {
        const token = `${installation}:${resets}:${++occurrence}`;
        actions ??= new Map();
        const action = new RenderAction();
        action.id = id.slice(0, 512);
        action.truncated = id.length > 512;
        actions.set(token, action);
        return token;
      },
      endAction: (id): RenderAction | undefined => {
        const action = actions?.get(id);
        if (!action) return undefined;
        actions?.delete(id);
        const oversized = (): boolean => {
          const json = JSON.stringify(action, null, 2);
          const nested = json.replace(/\n/g, '\n            ');
          return new TextEncoder().encode(nested).length > 256 * 1024;
        };
        if (oversized()) {
          action.truncated = true;
          action.commitDetails = [];
          if (oversized()) {
            action.omittedComponents = Object.keys(action.byComponent).length;
            action.byComponent = {};
          }
        }
        return action;
      },
      markStartup: (name): void => {
        milestones[name] ??= now();
      },
      snapshot,
      reset: (): ReactWorkSnapshot => {
        actions?.clear();
        resets += 1;
        commits = 0;
        performedWorkFibers = 0;
        return snapshot();
      },
    },
  };
}

/**
 * Installs the counting hook and its query on `target` (the page's global
 * object) in E2E builds. Never replaces an existing DevTools hook.
 */
export function installReactWorkHook(target: object): boolean {
  if (!__CANOPY_E2E__) return false;
  if (Reflect.has(target, DEVTOOLS_HOOK_KEY)) return false;
  const { hook, query } = createReactWorkHook();
  Object.defineProperties(target, {
    // Writable, like the DevTools extension's own hook, so a script that
    // replaces it never throws. React keeps the hook it injected into.
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      configurable: true,
      writable: true,
      value: hook,
    },
    __CANOPY_REACT_WORK__: { configurable: true, value: Object.freeze(query) },
  });
  return true;
}
