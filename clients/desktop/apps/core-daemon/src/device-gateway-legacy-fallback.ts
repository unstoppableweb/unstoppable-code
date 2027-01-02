export type DeviceReadWithFallback<Held, File> =
  | { readonly source: 'custody'; readonly held: Held }
  | {
      readonly source: 'file';
      readonly file: File | null;
      readonly settled: boolean;
    };

export async function readDeviceWithLegacyFallback<
  Held extends { readonly kind: string },
  File,
>(
  readDevice: () => Promise<Held>,
  readFile: () => Promise<File | null>,
): Promise<DeviceReadWithFallback<Held, File>> {
  let held = await readDevice();
  for (let retried = false; ; retried = true) {
    if (held.kind !== 'notServed' && held.kind !== 'notSeeded')
      return { source: 'custody', held };
    const file = await readFile();
    if (file !== null || held.kind === 'notServed')
      return { source: 'file', file, settled: true };
    if (retried) return { source: 'file', file: null, settled: false };
    held = await readDevice();
  }
}
