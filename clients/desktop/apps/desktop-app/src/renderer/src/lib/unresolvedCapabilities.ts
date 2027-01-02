export function formatUnresolvedCapabilitiesNotice(count: number): string {
  return `Added with ${count} item${
    count === 1 ? '' : 's'
  } unavailable on this device.`;
}
