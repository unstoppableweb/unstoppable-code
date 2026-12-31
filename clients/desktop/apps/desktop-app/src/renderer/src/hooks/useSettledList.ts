import { useState } from 'react';

export function useSettledList<T>(
  loading: boolean,
  list: T | undefined,
): T | undefined {
  const [settled, setSettled] = useState(() => (loading ? undefined : list));
  if (!loading && settled !== list) setSettled(() => list);
  return loading ? settled : list;
}
