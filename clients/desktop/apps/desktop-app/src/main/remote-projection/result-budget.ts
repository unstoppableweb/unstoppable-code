import { REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES } from '@canopy/protocol/remote-control/shell';

export function resultByteLength(result: unknown): number {
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

export function fitListResult<TItem, TResult>(
  items: TItem[],
  build: (items: TItem[], truncated: boolean) => TResult,
  truncated = false,
): TResult {
  const complete = build(items, truncated);
  if (resultByteLength(complete) <= REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES) {
    return complete;
  }
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = build(items.slice(0, mid), true);
    if (
      resultByteLength(candidate) <= REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES
    ) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return build(items.slice(0, low), true);
}
