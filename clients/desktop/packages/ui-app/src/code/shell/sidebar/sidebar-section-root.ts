import { useEffect, useRef } from 'react';

export interface SidebarSectionRootReset {
  readonly atRoot: () => boolean;
  readonly resetInPlace: () => void;
}

export interface SidebarSectionRootReturn {
  readonly section: SidebarSectionRootReset | undefined;
  readonly enterRoot: () => void;
}

export function returnSidebarSectionToRoot({
  section,
  enterRoot,
}: SidebarSectionRootReturn): void {
  if (section?.atRoot() === true) {
    section.resetInPlace();
    return;
  }
  enterRoot();
}

export interface SidebarSectionRootRegistry {
  readonly register: (section: SidebarSectionRootReset) => () => void;
  readonly current: () => SidebarSectionRootReset | undefined;
}

export function createSidebarSectionRootRegistry(): SidebarSectionRootRegistry {
  let current: SidebarSectionRootReset | undefined;
  return {
    register: (section) => {
      current = section;
      return (): void => {
        if (current === section) current = undefined;
      };
    },
    current: () => current,
  };
}

export function useSidebarSectionRoot(
  registry: SidebarSectionRootRegistry | null | undefined,
  atRoot: boolean,
  resetInPlace: () => void,
): void {
  const latest = useRef({ atRoot, resetInPlace });
  useEffect(() => {
    latest.current = { atRoot, resetInPlace };
  });
  useEffect(
    () =>
      registry?.register({
        atRoot: () => latest.current.atRoot,
        resetInPlace: () => latest.current.resetInPlace(),
      }),
    [registry],
  );
}

const SCROLL_CONTAINER_SELECTOR = [
  '[data-radix-scroll-area-viewport]',
  '[data-slot="scroll-area-viewport"]',
  '[class*="overflow-auto"]',
  '[class*="overflow-scroll"]',
  '[class*="overflow-y-auto"]',
  '[class*="overflow-y-scroll"]',
  '[style*="overflow"]',
].join(',');

export function scrollSectionToTop(element: Element | null | undefined): void {
  if (!element) return;
  const scrolled: Element[] = [];
  for (
    let node: Element | null = element;
    node !== null;
    node = node.parentElement
  ) {
    if (node.scrollTop !== 0) scrolled.push(node);
  }
  for (const node of element.querySelectorAll(SCROLL_CONTAINER_SELECTOR)) {
    if (node.scrollTop !== 0) scrolled.push(node);
  }
  for (const node of scrolled) node.scrollTop = 0;
}
