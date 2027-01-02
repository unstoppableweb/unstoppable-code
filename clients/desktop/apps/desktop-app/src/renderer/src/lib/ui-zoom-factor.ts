export function readUiZoomFactor(): number {
  const read = window.api?.getUiZoomFactor;
  if (typeof read !== 'function') return 1;
  const factor = read();
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}
