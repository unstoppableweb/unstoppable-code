import { useEffect } from 'react';
import { create } from 'zustand';

export const SAVE_FIRST = 'Save or cancel your edit first.';
export const useOpenEdits = create<Partial<Record<string, number>>>(() => ({}));

function change(scope: string, by: number): void {
  useOpenEdits.setState((edits) => ({
    [scope]: (edits[scope] ?? 0) + by,
  }));
}

export function OpenEdit({ scope }: { readonly scope: string }): null {
  useEffect(() => {
    change(scope, 1);
    return (): void => change(scope, -1);
  }, [scope]);
  return null;
}
