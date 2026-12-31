import type { SidebarItem } from '@canopy/desktop-shared/types';
import { useProjectsStore } from '@/stores/projectsStore';

function sameFields(
  left: object,
  right: object,
  apart: string,
  sameApart: (left: unknown, right: unknown) => boolean,
): boolean {
  if (left === right) return true;
  return Array.from(
    new Set([...Object.keys(left), ...Object.keys(right)]),
  ).every((key) => {
    const before: unknown = Reflect.get(left, key);
    const after: unknown = Reflect.get(right, key);
    return (
      Object.is(before, after) || (key === apart && sameApart(before, after))
    );
  });
}

function sameWorktrees(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const next: unknown[] = right;
  return (
    left.length === next.length &&
    left.every((before: unknown, index) => {
      const after = next[index];
      return (
        typeof before === 'object' &&
        before !== null &&
        typeof after === 'object' &&
        after !== null &&
        sameFields(before, after, 'lastKnownPrStatus', () => true)
      );
    })
  );
}

function createSidebarProjectsReader(): (
  projects: SidebarItem[],
) => SidebarItem[] {
  let seen: SidebarItem[] | undefined;
  let shown: SidebarItem[] = [];
  return (projects) => {
    if (projects === seen) return shown;
    const onlyPrStatusChanged =
      seen !== undefined &&
      projects.length === shown.length &&
      projects.every((project, index) =>
        sameFields(shown[index], project, 'worktrees', sameWorktrees),
      );
    seen = projects;
    if (!onlyPrStatusChanged) shown = projects;
    return shown;
  };
}

const readSidebarProjects = createSidebarProjectsReader();

export function useSidebarProjects(): SidebarItem[] {
  return useProjectsStore((state) => readSidebarProjects(state.projects));
}
