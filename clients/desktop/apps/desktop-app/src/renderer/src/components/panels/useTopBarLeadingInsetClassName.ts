import { useSidebarStore } from '@/stores/sidebarStore';

export function useTopBarLeadingInsetClassName(): 'pl-1' | 'pl-2.25' {
  const sidebarHidden = useSidebarStore((s) => s.hidden);
  return !sidebarHidden ? 'pl-1' : 'pl-2.25';
}
