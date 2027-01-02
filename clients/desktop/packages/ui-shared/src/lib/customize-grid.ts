export const CUSTOMIZE_ROW_GRID_CLASS = 'grid grid-cols-1 gap-y-2';

export function gridRowNeighbor(
  items: readonly HTMLElement[],
  index: number,
  step: 1 | -1,
): HTMLElement | undefined {
  const from = items[index]?.getBoundingClientRect();
  if (from === undefined || from.height === 0) return items[index + step];
  let next: HTMLElement | undefined;
  let nextRow = Infinity;
  let nextOffset = Infinity;
  for (const item of items) {
    const rect = item.getBoundingClientRect();
    const row = (rect.top - from.top) * step;
    if (row < 1 || rect.height === 0) continue;
    const offset = Math.abs(rect.left - from.left);
    const sameRow = Math.abs(row - nextRow) <= 1;
    if ((!sameRow && row < nextRow) || (sameRow && offset < nextOffset)) {
      next = item;
      nextRow = row;
      nextOffset = offset;
    }
  }
  return next;
}
