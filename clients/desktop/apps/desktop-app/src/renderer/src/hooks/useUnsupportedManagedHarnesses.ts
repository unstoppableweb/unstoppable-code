import { useEffect, useState } from 'react';
import type { ModelPickerManagedHarness } from '@canopy/ui-shared/components';
import { readAntigravityHostSupport } from '@/lib/antigravity-settings';

const MANAGED_HARNESSES: readonly ModelPickerManagedHarness[] = [
  'antigravity',
  'cursor',
  'copilot',
  'opencode',
];
const known = new Map<ModelPickerManagedHarness, boolean>();
const pending = new Map<ModelPickerManagedHarness, Promise<void>>();

async function readSupported(
  harness: ModelPickerManagedHarness,
): Promise<boolean | undefined> {
  switch (harness) {
    case 'antigravity':
      return readAntigravityHostSupport();
    case 'cursor':
      return (await window.api.cursorConnection?.status())?.supported;
    case 'copilot':
      return (await window.api.copilotConnection?.status())?.supported;
    case 'opencode':
      return (await window.api.opencodeConnection?.status())?.supported;
  }
}

function load(harness: ModelPickerManagedHarness): Promise<void> {
  const existing = pending.get(harness);
  if (existing) return existing;
  const read = Promise.allSettled([readSupported(harness)]).then(([result]) => {
    if (result?.status === 'fulfilled' && result.value !== undefined)
      known.set(harness, result.value);
  });
  pending.set(harness, read);
  return read;
}

function unsupportedOf(
  harnesses: readonly ModelPickerManagedHarness[],
): ReadonlySet<ModelPickerManagedHarness> {
  return new Set(harnesses.filter((harness) => known.get(harness) === false));
}

export function useUnsupportedManagedHarnesses(
  harnesses: readonly ModelPickerManagedHarness[],
): ReadonlySet<ModelPickerManagedHarness> {
  const key = [...harnesses].sort().join(',');
  const [unsupported, setUnsupported] = useState(() =>
    unsupportedOf(harnesses),
  );
  useEffect(() => {
    const names = key.split(',');
    const wanted = MANAGED_HARNESSES.filter((harness) =>
      names.includes(harness),
    );
    let mounted = true;
    void Promise.all(wanted.map(load)).then(() => {
      if (mounted) setUnsupported(unsupportedOf(wanted));
    });
    return (): void => {
      mounted = false;
    };
  }, [key]);
  return unsupported;
}

export function antigravityPickerEntry(input: {
  hostSupport: boolean | undefined;
  released: boolean;
  available: boolean;
}): { listed: boolean; unsupported: boolean } {
  return {
    listed:
      input.hostSupport !== undefined && (input.released || input.available),
    unsupported: input.hostSupport === false,
  };
}
